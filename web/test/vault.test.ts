import { readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "./browser";
import { FakeHub, FakeStream, host, json } from "./fake-hub";
import { FakePasskey, wallet } from "./passkey";
import type { PasskeyKey } from "../src/vault/passkey";
import type { StoredKey } from "../src/vault/store";
import { utf8 } from "../src/vault/bytes";
// @ts-expect-error plain JavaScript, shared with the mock Hub
import { openSecret } from "../dev/open-secret.mjs";

const stored = new Map<string, StoredKey>();
let storage: "works" | "missing" = "works";
vi.mock("../src/vault/store", () => ({
  loadKey: async (user: string) => { if (storage === "missing") throw new Error("no database"); return stored.get(user); },
  saveKey: async (key: StoredKey) => { if (storage === "missing") throw new Error("no database"); stored.set(key.user, structuredClone(key)); },
  clearKeys: async () => { stored.clear(); },
}));
const secrets: Uint8Array[] = [];
let checks = 0;
/** Holds the answers of the next check back. */
let held: Promise<void> | undefined;
vi.mock("../src/vault/client", async () => {
  const cipher = await import("../src/vault/cipher");
  const seen = (secret: () => never) => { const value = secret(); if (!secrets.includes(value)) secrets.push(value); return value; };
  class ClosedKey extends Error {}
  return {
    ClosedKey,
    decryptInWorker: (entry: never, secret: () => never) => cipher.openEntry(entry, seen(secret)).catch((error) => { throw error instanceof cipher.WrongSecret ? new ClosedKey(error.message) : error; }),
    encryptInWorker: async (bytes: never, secret: () => never) => cipher.encrypt(bytes, seen(secret)),
    checkInWorker: async (entries: unknown[], secret: () => never) => { checks += entries.length; const answers = await cipher.tryEntries(entries as never, seen(secret)); await held; return answers; },
    stopWorker: vi.fn(),
  };
});
const user = "00000000-0000-4000-8000-0000000000aa";
let fresh: PasskeyKey | null | undefined;
vi.mock("../src/api/session", () => ({
  session: () => ({ state: "signed-in", user: { id: user, username: "john" } }),
  takePasskeyKey: () => { const key = fresh; fresh = undefined; return key; },
}));

const vault = { ...await import("../src/vault/vault"), ...await import("../src/vault/manage"), ...await import("../src/vault/closed"), ...await import("../src/vault/devices"), ...await import("../src/vault/entries") };
const { ClosedKey } = await import("../src/vault/client");
const { decrypt, encrypt } = await import("../src/vault/cipher");
const { secretId, seal } = await import("../src/vault/passkey");
const { startSync, sync } = await import("../src/data/sync");
const desktop = JSON.parse(readFileSync(new URL("../../hub/contracts/portal-hub/v2/fixtures/vault-key-desktop.json", import.meta.url), "utf8"));
const keyFile = new TextDecoder().decode(await decrypt(desktop.key.encryption, utf8(desktop.vault_secret)));
const pem = "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----";

let hub: FakeHub;
/** What the Hub has for each passkey, with its rules. */
let copies: Map<string, { sealed_secret: string; secret_id: string } | undefined>;
let enrollments: any[];
let phone: FakePasskey, laptop: FakePasskey;
let stops: (() => void)[] = [];
const at = "2026-12-22T12:00:00Z";
const until = (check: () => boolean) => vi.waitFor(() => { if (!check()) throw new Error(`still ${vault.vaultAccess()}: ${vault.vaultProblem()}`); }, { timeout: 5000, interval: 5 });
const put = (id: string, copy: { sealed_secret: string; secret_id: string }) => {
  if (!copies.has(id)) return json({ error: "passkey was not found" }, 404);
  if (copies.get(id) || [...copies.values()].some((item) => item && item.secret_id !== copy.secret_id)) return json({ error: "taken" }, 409);
  copies.set(id, copy);
  return new Response(null, { status: 204 });
};
const begin = async () => {
  stops = [startSync(), vault.startVault(), vault.startDevices()];
  await until(() => vault.vaultAccess() !== "loading" && Boolean(sync.ready));
};
const signIn = async (passkey: FakePasskey) => { fresh = passkey.opens ? await passkey.key() : null; await begin(); };
const signOut = () => { stops.forEach((stop) => stop()); stops = []; };
/** The page goes without its cleanup, so what is stored stays. */
const reload = async () => { const kept = new Map(stored); signOut(); for (const [name, key] of kept) stored.set(name, key); await begin(); };
const wiped = () => secrets.length > 0 && secrets.every((secret) => secret.every((byte) => byte === 0));

beforeEach(() => {
  stored.clear();
  secrets.length = 0;
  storage = "works";
  checks = 0;
  fresh = undefined;
  enrollments = [];
  FakeStream.all = [];
  phone = new FakePasskey("cGhvbmU");
  laptop = new FakePasskey("bGFwdG9w");
  Object.assign(wallet, { passkeys: [phone], asked: [], wait: undefined });
  copies = new Map([[phone.id, undefined]]);
  hub = new FakeHub([host(1, { auth: { type: "public_key", key_path: null, vault_key_id: desktop.key.id } }), host(2)]);
  hub.other = (method, path, body) => {
    const passkey = /^\/api\/vault\/passkeys(?:\/(.+))?$/.exec(path);
    if (passkey && method === "DELETE") {
      const { keys, secrets = [] } = hub.services.vault.payload;
      if (keys.length || secrets.length) return json({ error: "the vault is not empty" }, 409);
      for (const id of copies.keys()) copies.set(id, undefined);
      return new Response(null, { status: 204 });
    }
    if (passkey) return passkey[1] ? put(passkey[1], body) : json({ passkeys: [...copies].map(([credential_id, copy]) => ({ credential_id, sealed_secret: copy?.sealed_secret ?? null })) });
    const [, id, action] = /^\/api\/vault\/enrollments(?:\/([^/?]+))?(?:\/(\w+))?/.exec(path) ?? [];
    if (!id) return json({ enrollments });
    const found = enrollments.find((item) => item.id === id);
    if (action === "approve") Object.assign(found, { status: "approved", ...body });
    if (action === "revoke") Object.assign(found, { status: "revoked", encrypted_secret_base64: null });
    return json(found);
  };
});
afterEach(signOut);

describe("the passkey opens the vault", () => {
  it("at the first sign-in, which also makes the vault's secret", async () => {
    await signIn(phone);
    expect(vault.vaultAccess()).toBe("unlocked");
    expect(vault.vaultProblem()).toBeUndefined();
    await vault.addVaultKey("work", pem);
    const [key] = hub.services.vault.payload.keys;
    expect(await vault.privateKey(key.id)).toBe(pem + "\n");
    expect(wallet.asked).toHaveLength(0);
    const secret = new TextDecoder().decode(secrets[0]);
    expect(Buffer.from(secret, "base64")).toHaveLength(32);
    // Nothing that opens the vault goes to the Hub.
    const sent = JSON.stringify(hub.requests);
    expect(sent).toContain(copies.get(phone.id)!.sealed_secret);
    for (const value of [phone.answer(), secret, Buffer.from(secret).toString("base64"), Buffer.from(phone.answer(), "base64").toString("base64url")]) expect(sent).not.toContain(value);
  });

  it("and again after a reload, without a question", async () => {
    await signIn(phone);
    await vault.addVaultKey("work", pem);
    const { id } = hub.services.vault.payload.keys[0];
    expect(stored.get(user)!.key.extractable).toBe(false);
    await reload();
    expect(vault.vaultAccess()).toBe("unlocked");
    expect(await vault.privateKey(id)).toBe(pem + "\n");
    expect(wallet.asked).toHaveLength(0);
  });

  it("until sign-out, which leaves nothing behind", async () => {
    await signIn(phone);
    await vault.addVaultKey("work", pem);
    const { id } = hub.services.vault.payload.keys[0];
    signOut();
    expect(vault.vaultAccess()).toBe("loading");
    expect(wiped()).toBe(true);
    expect(stored.size).toBe(0);
    await begin();
    expect(vault.vaultAccess()).toBe("locked");
    signOut();
    await signIn(phone);
    expect(await vault.privateKey(id)).toBe(pem + "\n");
  });

  it("asks for it once when a key is needed", async () => {
    await signIn(phone);
    await vault.addVaultKey("work", pem);
    const { id } = hub.services.vault.payload.keys[0];
    signOut();
    copies.set(laptop.id, undefined);
    await begin();
    expect(vault.vaultAccess()).toBe("locked");
    expect(vault.vaultProblem()).toBeUndefined();
    expect(await Promise.all([vault.privateKey(id), vault.privateKey(id)])).toEqual([pem + "\n", pem + "\n"]);
    expect(wallet.asked).toHaveLength(1);
    // The laptop's passkey would not open it yet.
    expect(wallet.asked[0]!.allowCredentials!.map((item) => Buffer.from(item.id as Uint8Array).toString("base64url"))).toEqual([phone.id]);
    expect(wallet.asked[0]).toMatchObject({ userVerification: "required" });
    expect(new TextDecoder().decode((wallet.asked[0]!.extensions as any).prf.eval.first)).toBe("Portal vault");
    await reload();
    expect(vault.vaultAccess()).toBe("unlocked");
  });

  it("in a private window too, but not after a reload", async () => {
    storage = "missing";
    await signIn(phone);
    expect(vault.vaultAccess()).toBe("unlocked");
    await reload();
    expect(vault.vaultAccess()).toBe("locked");
    expect(vault.vaultProblem()).toBeUndefined();
  });

  it("with the first secret when two browsers sign in at the same time", async () => {
    const theirs = utf8("made in the other browser");
    const copy = { sealed_secret: await seal(await phone.key(), theirs), secret_id: await secretId(theirs) };
    hub.before = (method, path) => { if (method === "PUT" && path.startsWith("/api/vault/passkeys/") && !copies.get(phone.id)) copies.set(phone.id, copy); return undefined; };
    await signIn(phone);
    expect(vault.vaultAccess()).toBe("unlocked");
    expect(copies.get(phone.id)).toBe(copy);
    await vault.addVaultKey("work", pem);
    expect(new TextDecoder().decode(await decrypt(hub.services.vault.payload.keys[0].encryption, utf8("made in the other browser")))).toBe(pem + "\n");
  });

  it("once the Hub is back, still without a question", async () => {
    await signIn(phone);
    hub.before = (_, path) => (path === "/api/vault/passkeys" ? json({ error: "The Hub is busy." }, 503) : undefined);
    await reload();
    expect(vault.vaultAccess()).toBe("locked");
    expect(vault.vaultProblem()).toMatch(/busy/);
    await expect(vault.unlockVault()).rejects.toThrow(/busy/);
    hub.before = () => undefined;
    await vault.unlockVault();
    expect(vault.vaultAccess()).toBe("unlocked");
    expect(vault.vaultProblem()).toBeUndefined();
    expect(wallet.asked).toHaveLength(0);
  });

  it("also in the other tabs, when one tab asked for it", async () => {
    await signIn(phone);
    const kept = stored.get(user)!;
    signOut();
    await begin();
    expect(vault.vaultAccess()).toBe("locked");
    stored.set(user, kept);
    const tab = new BroadcastChannel("portal-vault");
    tab.postMessage("changed");
    await until(() => vault.vaultAccess() === "unlocked");
    tab.close();
  });
});

describe("a second passkey", () => {
  beforeEach(async () => {
    await signIn(phone);
    await vault.addVaultKey("work", pem);
    signOut();
    copies.set(laptop.id, undefined);
  });

  it("opens the vault after the first one did so once", async () => {
    wallet.passkeys = [laptop, phone];
    await signIn(laptop);
    expect(vault.vaultAccess()).toBe("locked");
    expect(vault.vaultProblem()).toMatch(/new and can't open your vault yet/);
    expect(copies.get(laptop.id)).toBeUndefined();
    await vault.unlockVault();
    expect(vault.unreadyPasskeys()).toBe(0);
    expect(copies.get(laptop.id)!.secret_id).toBe(copies.get(phone.id)!.secret_id);
    expect(copies.get(laptop.id)!.sealed_secret).not.toBe(copies.get(phone.id)!.sealed_secret);
    expect(stored.get(user)!.credential).toBe(laptop.id);
    wallet.asked = [];
    await reload();
    expect(await vault.privateKey(hub.services.vault.payload.keys[0].id)).toBe(pem + "\n");
    expect(wallet.asked).toHaveLength(0);
  });

  it("is no spare until then, and the page can say so", async () => {
    await signIn(phone);
    expect(vault.unreadyPasskeys()).toBe(1);
    copies.set("dGFibGV0", undefined);
    await vault.checkVault();
    expect(vault.unreadyPasskeys()).toBe(2);
  });

  it("helps when the first one was replaced and does not fit any more", async () => {
    wallet.passkeys = [laptop, phone];
    await signIn(laptop);
    await vault.unlockVault();
    signOut();
    const replaced = new FakePasskey(phone.id);
    wallet.passkeys = [laptop];
    await signIn(replaced);
    expect(vault.vaultAccess()).toBe("locked");
    expect(vault.vaultProblem()).toMatch(/no longer fits/);
    const before = copies.get(phone.id);
    await vault.unlockVault();
    expect(vault.vaultAccess()).toBe("unlocked");
    expect(copies.get(phone.id)).toBe(before);
    // From now on the one that works is remembered.
    expect(stored.get(user)!.credential).toBe(laptop.id);
    wallet.asked = [];
    await reload();
    expect(vault.vaultAccess()).toBe("unlocked");
    expect(wallet.asked).toHaveLength(0);
  });
});

describe("a passkey reset in another browser", () => {
  /** The Hub has a new passkey, and another browser made a new secret with it. */
  const reset = async () => {
    copies = new Map([[laptop.id, undefined]]);
    const secret = utf8("the secret after the reset");
    put(laptop.id, { sealed_secret: await seal(await laptop.key(), secret), secret_id: await secretId(secret) });
    wallet.passkeys = [laptop];
  };

  it("does not let an open page encrypt with the old secret", async () => {
    await signIn(phone);
    await vault.addVaultKey("before", pem);
    await reset();
    // This page slept, so it did not hear about it.
    await vault.addVaultKey("after", pem);
    expect(wallet.asked).toHaveLength(1);
    expect(new TextDecoder().decode(await decrypt(hub.services.vault.payload.keys[1].encryption, utf8("the secret after the reset")))).toBe(pem + "\n");
    expect(secrets[0]!.every((byte) => byte === 0)).toBe(true);
    expect(stored.get(user)!.credential).toBe(laptop.id);
    await expect(vault.privateKey(hub.services.vault.payload.keys[0].id)).rejects.toBeInstanceOf(ClosedKey);
  });

  it("reaches the other tabs", async () => {
    await signIn(phone);
    await reset();
    stored.set(user, { ...await laptop.key(), user });
    const tab = new BroadcastChannel("portal-vault");
    tab.postMessage("changed");
    await until(() => vault.vaultAccess() === "unlocked" && new TextDecoder().decode(vault.currentSecret()) === "the secret after the reset");
    tab.close();
    await vault.addVaultKey("after", pem);
    expect(wallet.asked).toHaveLength(0);
  });

  it("does not leave a stored key in the way", async () => {
    await signIn(phone);
    await reset();
    await reload();
    expect(vault.vaultAccess()).toBe("locked");
    expect(vault.vaultProblem()).toBeUndefined();
    expect(stored.size).toBe(0);
    await vault.unlockVault();
    expect(vault.vaultAccess()).toBe("unlocked");
    expect(wallet.asked).toHaveLength(1);
  });
});

it("does not remember a check that a new secret overtook", async () => {
  await signIn(phone);
  await vault.addVaultKey("work", pem);
  const key = hub.services.vault.payload.keys[0];
  let answer = () => {};
  held = new Promise((resolve) => { answer = resolve; });
  const check = vault.opensKey(key);
  await until(() => checks === 1);
  const secret = utf8("the secret after the reset");
  copies = new Map([[laptop.id, { sealed_secret: await seal(await laptop.key(), secret), secret_id: await secretId(secret) }]]);
  stored.set(user, { ...await laptop.key(), user });
  await vault.checkVault();
  held = undefined;
  answer();
  expect(await check).toBe(false);
  expect(vault.isClosed(key)).toBe(true);
});

describe("a passkey that does not open the vault", () => {
  it("because it can only sign in", async () => {
    const old = new FakePasskey(phone.id, false);
    wallet.passkeys = [old];
    await signIn(old);
    expect(vault.vaultAccess()).toBe("locked");
    // The page says so before anyone tries.
    expect(vault.passkeyCannotOpen()).toBe(true);
    expect(vault.vaultProblem()).toMatch(/You need a new passkey/);
    await expect(vault.addVaultKey("work", pem)).rejects.toThrow(/can sign in, but it can't open a vault/);
    // Also after a reload, once it was tried.
    await reload();
    expect(vault.passkeyCannotOpen()).toBe(false);
    await expect(vault.unlockVault()).rejects.toThrow();
    expect(vault.passkeyCannotOpen()).toBe(true);
    expect(hub.services.vault.payload.keys).toHaveLength(0);
    expect(copies.get(phone.id)).toBeUndefined();
  });

  it("because the question was closed, and can be asked again", async () => {
    await begin();
    wallet.passkeys = [];
    await expect(vault.unlockVault()).rejects.toThrow(/not allowed/);
    expect(vault.vaultAccess()).toBe("locked");
    wallet.passkeys = [phone];
    await vault.unlockVault();
    expect(vault.vaultAccess()).toBe("unlocked");
  });

  it("because the owner signed out meanwhile", async () => {
    await begin();
    let answer = () => {};
    wallet.wait = new Promise((resolve) => { answer = resolve; });
    const opening = vault.unlockVault();
    await until(() => wallet.asked.length === 1);
    signOut();
    answer();
    await expect(opening).rejects.toThrow(/signed out/);
    expect(vault.vaultAccess()).toBe("loading");
    expect(stored.size).toBe(0);
    expect(copies.get(phone.id)).toBeUndefined();
  });
});

describe("a key that Portal desktop locked", () => {
  beforeEach(async () => {
    hub.services.vault.payload.keys.push(structuredClone(desktop.key));
    await signIn(phone);
  });

  it("is found, and says what helps when it is used", async () => {
    await vault.addVaultKey("work", pem);
    await vault.findClosedKeys();
    expect(sync.services.vault.payload.keys.map(vault.isClosed)).toEqual([true, false]);
    await vault.findClosedKeys();
    expect(checks).toBe(2);
    await expect(vault.privateKey(desktop.key.id)).rejects.toBeInstanceOf(ClosedKey);
    await expect(vault.privateKey(desktop.key.id)).rejects.toThrow(/added in Portal desktop/);
    // The next sign-in can have another secret.
    signOut();
    expect(vault.isClosed(desktop.key)).toBe(false);
  });

  it("opens with the passkey once its key file was chosen, and the desktop keeps its own entry", async () => {
    await vault.findClosedKeys();
    await vault.reopenVaultKey(desktop.key, keyFile);
    const [first, second] = hub.services.vault.payload.keys;
    expect(first).toEqual(desktop.key);
    expect(second).toMatchObject({ name: `${desktop.key.name} (browser)`, fingerprint: desktop.key.fingerprint, public_key: desktop.key.public_key, algorithm: desktop.key.algorithm });
    // Hosts name the first entry.
    expect(await vault.privateKey(desktop.key.id)).toBe(keyFile);
    expect(await vault.privateKey(second.id)).toBe(keyFile);
    // People see one key.
    expect(vault.vaultKeys().map((key) => key.id)).toEqual([desktop.key.id]);
    expect(vault.isClosed(vault.vaultKeys()[0]!)).toBe(false);
    expect(vault.isForeign(vault.vaultKeys()[0]!)).toBe(true);
    for (const id of [first.id, second.id]) expect(vault.hostsUsingKey(id).map((item) => item.name)).toEqual(["host-1"]);
    // Again changes nothing.
    await vault.reopenVaultKey(desktop.key, keyFile);
    expect(hub.services.vault.payload.keys).toHaveLength(2);
    await vault.deleteVaultKey(first.id);
    expect(hub.services.vault.payload.keys).toHaveLength(0);
  });

  it("does not take another key or a file that names no key", async () => {
    await expect(vault.reopenVaultKey({ ...desktop.key, fingerprint: "SHA256:other" }, keyFile)).rejects.toThrow("This is another key.");
    await expect(vault.reopenVaultKey(desktop.key, pem)).rejects.toThrow(/older format/);
    expect(hub.services.vault.payload.keys).toEqual([desktop.key]);
  });

  it("gets the fingerprint that the desktop left out, and nothing else changes in its entry", async () => {
    const { fingerprint, public_key, algorithm, ...bare } = desktop.key;
    hub.change("vault", (draft) => { draft.keys = [bare]; });
    await until(() => !sync.services.vault.payload.keys[0]!.fingerprint);
    await vault.reopenVaultKey(bare, keyFile);
    const [first] = hub.services.vault.payload.keys;
    expect(first).toEqual({ ...desktop.key, updated_at: first.updated_at });
    expect(vault.vaultKeys()).toHaveLength(1);
    expect(await vault.privateKey(bare.id)).toBe(keyFile);
  });

  it("is not mixed up with another key in the vault that has no fingerprint", async () => {
    const other = { ...desktop.key, id: "other", name: "office", fingerprint: undefined, public_key: undefined };
    hub.change("vault", (draft) => { draft.keys.push(other); });
    await until(() => sync.services.vault.payload.keys.length === 2);
    await expect(vault.reopenVaultKey(other, keyFile)).rejects.toThrow(`This is the file of ${desktop.key.name}, which is in the vault too. Choose the file of office.`);
    expect(hub.services.vault.payload.keys).toHaveLength(2);
    expect(vault.vaultKeys()).toHaveLength(2);
  });

  it("opens by what the key is, not by what an entry says", async () => {
    await vault.reopenVaultKey(desktop.key, keyFile);
    // Someone with a stolen login gives another key of the owner the same fingerprint.
    hub.change("vault", (draft) => { draft.keys = [{ ...draft.keys[1], id: "a", fingerprint: "SHA256:x" }, { ...draft.keys[0], id: "b", fingerprint: "SHA256:x" }]; });
    await until(() => sync.services.vault.payload.keys[0]!.id === "a");
    const error = await vault.privateKey("a").catch((error) => error);
    expect(String(error)).toMatch(/not the key that the vault says|can't open this key/);
  });

  it("is not added a second time", async () => {
    await vault.addVaultKey("the same key", keyFile);
    expect(vault.vaultKeys().map((key) => key.name)).toEqual([desktop.key.name]);
    expect(await vault.privateKey(desktop.key.id)).toBe(keyFile);
    await expect(vault.addVaultKey("once more", keyFile)).rejects.toThrow(`already in the vault as ${desktop.key.name}`);
    expect(hub.services.vault.payload.keys).toHaveLength(2);
  });

  it("is not mixed up with a damaged one", async () => {
    hub.change("vault", (draft) => { draft.keys.push({ ...structuredClone(desktop.key), id: "damaged", fingerprint: "SHA256:damaged", encryption: undefined }); });
    await until(() => sync.services.vault.payload.keys.length === 2);
    const error = await vault.privateKey("damaged").catch((error) => error);
    expect(error).not.toBeInstanceOf(ClosedKey);
    expect(error.message).toMatch(/is damaged/);
  });
});

describe("a new vault", () => {
  const tv = { id: "tv", name: "tv", kind: "vnc_password" };
  beforeEach(() => { hub.services.vault.payload = { keys: [structuredClone(desktop.key)], secrets: [tv] }; });

  it("removes everything and gets a new secret, without a question", async () => {
    await signIn(phone);
    await vault.addVaultKey("work", pem);
    const before = copies.get(phone.id)!;
    await vault.startNewVault();
    expect(hub.services.vault.payload).toEqual({ keys: [], secrets: [] });
    expect(vault.vaultAccess()).toBe("unlocked");
    expect(copies.get(phone.id)!.secret_id).not.toBe(before.secret_id);
    expect(secrets[0]!.every((byte) => byte === 0)).toBe(true);
    await vault.addVaultKey("again", keyFile);
    const [key] = hub.services.vault.payload.keys;
    expect(key.name).toBe("again");
    await reload();
    expect(await vault.privateKey(key.id)).toBe(keyFile);
    expect(wallet.asked).toHaveLength(0);
  });

  it("helps when the passkey no longer fits", async () => {
    await signIn(phone);
    signOut();
    const replaced = new FakePasskey(phone.id);
    wallet.passkeys = [replaced];
    await signIn(replaced);
    expect(vault.vaultProblem()).toMatch(/start a new vault/);
    await vault.startNewVault();
    expect(vault.vaultAccess()).toBe("unlocked");
    expect(vault.vaultProblem()).toBeUndefined();
  });

  it("can be started while the vault is locked, and opens when the passkey is asked", async () => {
    await begin();
    await vault.startNewVault();
    expect(hub.services.vault.payload.keys).toHaveLength(0);
    expect(vault.vaultAccess()).toBe("locked");
    expect(wallet.asked).toHaveLength(0);
    await vault.unlockVault();
    expect(vault.vaultAccess()).toBe("unlocked");
  });

  it("does not take what another device adds at that moment", async () => {
    await signIn(phone);
    const before = copies.get(phone.id);
    const late = { ...structuredClone(desktop.key), id: "late", name: "late", fingerprint: "SHA256:late" };
    let added = false;
    hub.before = (method, path) => { if (method === "PUT" && path === "/api/sync/v2" && !added) { added = true; hub.change("vault", (draft) => { draft.keys.push(late); }); } return undefined; };
    await expect(vault.startNewVault()).rejects.toThrow(/not empty/);
    expect(hub.services.vault.payload.keys.map((key: any) => key.id)).toEqual(["late"]);
    expect(copies.get(phone.id)).toBe(before);
    expect(vault.vaultAccess()).toBe("unlocked");
  });

  it("still says that the passkey can't open it", async () => {
    const old = new FakePasskey(phone.id, false);
    await signIn(old);
    await vault.startNewVault();
    expect(hub.services.vault.payload.keys).toHaveLength(0);
    expect(vault.vaultAccess()).toBe("locked");
    expect(vault.passkeyCannotOpen()).toBe(true);
  });
});

describe("keys", () => {
  it("adds, renames and deletes", async () => {
    hub.services.vault.payload.keys.push({ ...structuredClone(desktop.key), encryption: await encrypt(utf8(pem), utf8("x")) });
    await signIn(phone);
    await expect(vault.addVaultKey(" ", pem)).rejects.toThrow("Enter a name.");
    await vault.addVaultKey(" work ", pem);
    const added = hub.services.vault.payload.keys[1];
    // The desktop leaves unknown details out; null would come back as a change.
    expect(Object.keys(added)).toEqual(["id", "name", "created_at", "updated_at", "encryption"]);
    expect(added.name).toBe("work");
    const before = structuredClone(hub.services.vault.payload.keys[0]);
    await vault.renameVaultKey(added.id, "office");
    expect(hub.services.vault.payload.keys[1].name).toBe("office");
    expect(hub.services.vault.payload.keys[0]).toEqual(before);
    await vault.deleteVaultKey(added.id);
    expect(hub.services.vault.payload.keys).toHaveLength(1);
    await expect(vault.privateKey(added.id)).rejects.toThrow("no longer in the vault");
  });
});

describe("devices", () => {
  const device = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const request = (id: string, patch = {}) => ({
    id, device_name: "Pixel", public_key_algorithm: "RSA-OAEP-SHA256", public_key_der_base64: device.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    status: "pending", encrypted_secret_base64: null, created_at: at, updated_at: at, approved_at: null, revoked_at: null, ...patch,
  });

  it("get the secret when the owner approves them, with the passkey", async () => {
    enrollments = [request("phone")];
    await begin();
    await until(() => vault.vaultDevices().length === 1);
    const [reviewed] = vault.vaultDevices();
    expect(vault.vaultAccess()).toBe("locked");
    await vault.approveDevice(reviewed!);
    expect(wallet.asked).toHaveLength(1);
    expect(vault.vaultDevices()[0]!.status).toBe("approved");
    await vault.addVaultKey("work", pem);
    expect(openSecret(device.privateKey, enrollments[0].encrypted_secret_base64)).toBe(new TextDecoder().decode(secrets[0]));
    await expect(vault.approveDevice(reviewed!)).rejects.toThrow("already approved");
    await vault.revokeDevice("phone");
    expect(vault.vaultDevices()[0]!.status).toBe("revoked");
    expect(vault.vaultAccess()).toBe("unlocked");
  });

  it("get it only for the key that was reviewed", async () => {
    enrollments = [request("phone")];
    await signIn(phone);
    await until(() => vault.vaultDevices().length === 1);
    const [reviewed] = vault.vaultDevices();
    enrollments[0].public_key_der_base64 = "AAAA";
    await expect(vault.approveDevice(reviewed!)).rejects.toThrow("changed while you looked");
    expect(enrollments[0].status).toBe("pending");
  });

  it("are counted while they wait, at the start and when the page comes back", async () => {
    enrollments = [request("phone"), request("old", { status: "revoked" })];
    await signIn(phone);
    await until(() => vault.waitingDevices() === 1);
    enrollments.push(request("tablet"));
    page.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(vault.waitingDevices()).toBe(1);
    vi.useFakeTimers({ now: Date.now() + 120_000, toFake: ["Date"] });
    page.dispatchEvent(new Event("visibilitychange"));
    vi.useRealTimers();
    await until(() => vault.waitingDevices() === 2);
    signOut();
    expect(vault.waitingDevices()).toBe(0);
  });
});
