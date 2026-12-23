import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./browser";
import { FakeServer, json } from "./fake-server";
import { FakePasskey, wallet } from "./passkey";
import { setSessionKey } from "../src/api/http";
import { checkSession, unlock } from "../src/api/session";

// Adding a passkey against the rules of the server: only for who confirmed it with a
// passkey, and the vault's secret only as each passkey sealed it.

vi.mock("../src/vault/store", () => { const kept = new Map(); return { loadKey: async (user: string) => kept.get(user), saveKey: async (key: { user: string }) => { kept.set(key.user, key); }, clearKeys: async () => { kept.clear(); } }; });
const { startVault, vaultAccess, currentSecret, unreadyPasskeys } = await import("../src/vault/vault");
const { shareVaultWith } = await import("../src/vault/spare");
const { unseal } = await import("../src/vault/passkey");
const { createAdding } = await import("../src/pages/settings/adding");

let server: FakeServer;
let copies: Map<string, { sealed_secret: string; secret_id: string } | undefined>;
let confirmations: number;
let phone: FakePasskey, spare: FakePasskey;
/** The answer of the server that gets lost on its way. */
let lose: string | undefined;
let stop = () => {};
const challenge = { flow_id: "f", public_key: { publicKey: { challenge: "AAAA", user: { id: "AAAA", name: "john", displayName: "john" }, extensions: { uvm: true } } } };
const needsPasskey = () => (confirmations > 0 ? undefined : json({ error: "Confirm this with your passkey first.", code: "confirm" }, 403));

function answer(_method: string, path: string, body: any): Response | undefined {
  if (path === "/api/web/session") return json({ id: "u", username: "john" });
  if (path.endsWith("/confirm/start")) return json({ ...challenge, public_key: { publicKey: { challenge: "AAAA", allowCredentials: [...copies.keys()].map((id) => ({ type: "public-key", id })) } } });
  if (path.endsWith("/confirm/finish")) { if (!body.only_open) confirmations++; return json({ id: "u", username: "john" }); }
  if (path === "/api/account/passkeys/start") return needsPasskey() ?? json(challenge);
  if (path === "/api/account/passkeys/finish") {
    const refused = needsPasskey();
    if (refused) return refused;
    copies.set(body.credential.id, undefined);
    return json({ id: "row", name: "Security key" });
  }
  const passkey = /^\/api\/vault\/passkeys(?:\/(.+))?$/.exec(path);
  if (!passkey) return undefined;
  if (!passkey[1]) return json({ passkeys: [...copies].map(([credential_id, copy]) => ({ credential_id, sealed_secret: copy?.sealed_secret ?? null })) });
  if (!copies.has(passkey[1])) return json({ error: "unknown" }, 404);
  if (copies.get(passkey[1]) || [...copies.values()].some((copy) => copy && copy.secret_id !== body.secret_id)) return json({ error: "taken" }, 409);
  copies.set(passkey[1], body);
  return new Response(null, { status: 204 });
}

/** How the vault starts depends on what the passkey of the sign-in answered. */
async function begin(access: "unlocked" | "locked"): Promise<void> {
  if (access === "unlocked") {
    await unlock();
    confirmations = 0;
    wallet.asked = [];
  }
  stop = startVault();
  await vi.waitFor(() => expect(vaultAccess()).toBe(access));
}

beforeEach(async () => {
  phone = new FakePasskey("cGhvbmU");
  spare = new FakePasskey("c3BhcmU");
  Object.assign(wallet, { passkeys: [phone], asked: [], places: [], wanted: [], answersWhenMade: false, wait: undefined });
  copies = new Map([[phone.id, undefined]]);
  confirmations = 0;
  lose = undefined;
  server = new FakeServer();
  server.other = answer;
  server.after = (method, path) => { if (lose === `${method} ${path}`) { lose = undefined; throw new TypeError("network"); } return undefined; };
  setSessionKey("key");
  await checkSession();
});
afterEach(() => stop());
const asked = () => wallet.asked.map((question) => question.allowCredentials?.map((item) => Buffer.from(item.id as Uint8Array).toString("base64url")));
const secretOf = async (passkey: FakePasskey) => new TextDecoder().decode(await unseal(await passkey.key(), copies.get(passkey.id)!.sealed_secret));

describe("adding a passkey", () => {
  it("asks for one that works, makes the new one and gives it the vault", async () => {
    await begin("unlocked");
    const onAdded = vi.fn();
    const adding = createAdding(onAdded);
    wallet.places = [spare];
    await adding.go();
    expect(adding.error()).toBe("");
    expect([adding.step(), adding.opens(), adding.busy()]).toEqual(["done", true, false]);
    expect(adding.added()).toEqual({ id: "row", name: "Security key" });
    // The old one confirms, and this browser needs one more answer of the new one.
    expect(asked()).toEqual([[phone.id], [spare.id]]);
    expect(await secretOf(spare)).toBe(await secretOf(phone));
    expect(unreadyPasskeys()).toBe(0);
    expect(onAdded).toHaveBeenCalled();
    expect(wallet.wanted[0]!.extensions).toMatchObject({ uvm: true, prf: { eval: {} } });
    // Neither what the passkeys answered nor the secret went to the server.
    const sent = JSON.stringify(server.requests);
    const secret = new TextDecoder().decode(currentSecret());
    for (const value of [phone.answer(), spare.answer(), secret]) for (const encoding of ["base64", "base64url", "hex"] as const) {
      expect(sent).not.toContain(Buffer.from(value, "base64").toString(encoding).replace(/=+$/, ""));
    }
  });

  it("asks nothing more when the browser lets the new one answer right away", async () => {
    await begin("unlocked");
    wallet.places = [spare];
    wallet.answersWhenMade = true;
    const adding = createAdding(() => {});
    await adding.go();
    expect(adding.opens()).toBe(true);
    expect(asked()).toEqual([[phone.id]]);
    expect(await secretOf(spare)).toBe(await secretOf(phone));
  });

  it("opens the vault with the first answer when it was closed", async () => {
    await begin("unlocked");
    stop();
    await begin("locked");
    wallet.places = [spare];
    const adding = createAdding(() => {});
    await adding.go();
    expect(adding.opens()).toBe(true);
    expect(vaultAccess()).toBe("unlocked");
    expect(asked()).toEqual([[phone.id], [spare.id]]);
  });

  it("saves nothing of a passkey that can't open a vault, and offers another place", async () => {
    await begin("unlocked");
    const weak = new FakePasskey("d2Vhaw", false);
    wallet.places = [weak, spare];
    const adding = createAdding(() => {});
    await adding.go();
    expect([adding.weak(), adding.step(), adding.added()]).toEqual([true, "make", undefined]);
    expect([...copies.keys()]).toEqual([phone.id]);
    await adding.again();
    expect([adding.weak(), adding.opens()]).toEqual([false, true]);
    expect([...copies.keys()]).toEqual([phone.id, spare.id]);
  });

  it("keeps such a passkey when the owner wants it", async () => {
    await begin("unlocked");
    wallet.places = [new FakePasskey("d2Vhaw", false)];
    const adding = createAdding(() => {});
    await adding.go();
    await adding.keep();
    expect([adding.step(), adding.opens(), adding.weak()]).toEqual(["done", false, false]);
    expect(copies.get("d2Vhaw")).toBeUndefined();
    expect(copies.has("d2Vhaw")).toBe(true);
  });

  it("goes on at the step that failed", async () => {
    await begin("unlocked");
    const adding = createAdding(() => {});
    wallet.passkeys = [];
    await adding.go();
    expect(adding.step()).toBe("confirm");
    expect(adding.error()).toMatch(/cancelled or timed out/);
    wallet.passkeys = [phone];
    wallet.places = ["InvalidStateError"];
    await adding.go();
    expect(adding.step()).toBe("make");
    expect(adding.error()).toMatch(/in this place already/);
    // The new one is there, and the last question is closed.
    wallet.places = [spare];
    const { passkeys } = wallet;
    wallet.passkeys = Object.assign([], { push: () => 0 });
    await adding.go();
    expect(adding.step()).toBe("vault");
    expect(adding.error()).toMatch(/cancelled or timed out/);
    wallet.passkeys = [...passkeys, spare];
    await adding.go();
    expect([adding.step(), adding.opens(), adding.error()]).toEqual(["done", true, ""]);
    expect(confirmations).toBe(1);
    expect(wallet.wanted).toHaveLength(2);
  });

  it("asks again when the confirmation ran out, and keeps the passkey that was made", async () => {
    await begin("unlocked");
    wallet.places = [spare];
    const { credentials } = navigator, { create } = credentials;
    credentials.create = async (options) => { const made = await create.call(credentials, options); confirmations = 0; return made; };
    const adding = createAdding(() => {});
    await adding.go();
    credentials.create = create;
    expect([adding.step(), adding.opens()]).toEqual(["done", true]);
    expect(asked()).toEqual([[phone.id], [phone.id], [spare.id]]);
    expect(wallet.wanted).toHaveLength(1);
  });

  it("saves nothing after the dialog was closed", async () => {
    await begin("unlocked");
    const closed = new AbortController();
    wallet.places = [spare];
    const { credentials } = navigator, { create } = credentials;
    // The browser's own window was finished all the same.
    credentials.create = async (options) => { closed.abort(); return create.call(credentials, options); };
    const onAdded = vi.fn();
    await createAdding(onAdded, closed.signal).go();
    credentials.create = create;
    expect(copies.has(spare.id)).toBe(false);
    expect(onAdded).not.toHaveBeenCalled();
  });

  it("makes the first secret of a vault that no passkey could open", async () => {
    wallet.passkeys = [new FakePasskey(phone.id, false)];
    await begin("locked");
    wallet.places = [spare];
    const adding = createAdding(() => {});
    await adding.go();
    expect([adding.opens(), vaultAccess()]).toEqual([true, "unlocked"]);
    expect(copies.get(phone.id)).toBeUndefined();
    expect(copies.get(spare.id)).toBeDefined();
  });
});

describe("a passkey that is there already", () => {
  beforeEach(() => { copies.set(spare.id, undefined); wallet.passkeys = [phone, spare]; });

  it("gets the vault, also when it was closed here", async () => {
    await begin("unlocked");
    stop();
    await begin("locked");
    await shareVaultWith(spare.id);
    expect(asked()).toEqual([[phone.id], [spare.id]]);
    expect(await secretOf(spare)).toBe(await secretOf(phone));
  });

  it("gets it when only the answer of the server was lost", async () => {
    await begin("unlocked");
    lose = `PUT /api/vault/passkeys/${spare.id}`;
    await expect(shareVaultWith(spare.id)).rejects.toThrow("Can't reach Portal");
    await shareVaultWith(spare.id);
    expect(await secretOf(spare)).toBe(await secretOf(phone));
  });

  it("does not get a vault that has another secret by now", async () => {
    await begin("unlocked");
    copies = new Map([[phone.id, { sealed_secret: "AAAA", secret_id: "other" }], [spare.id, undefined]]);
    await expect(shareVaultWith(spare.id)).rejects.toThrow();
    expect(copies.get(spare.id)).toBeUndefined();
  });
});
