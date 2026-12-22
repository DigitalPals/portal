import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "./browser";
import { FakeHub, FakeStream, host, json } from "./fake-hub";
import type { Device } from "../src/vault/store";
import { fromBase64, utf8 } from "../src/vault/bytes";

const stored = new Map<string, Device>();
let storage: "works" | "missing" | "read-only" = "works";
vi.mock("../src/vault/store", () => ({
  loadDevice: async (user: string) => { if (storage === "missing") throw new Error("no database"); return stored.get(user); },
  saveDevice: async (device: Device) => { if (storage !== "works") throw new Error("DataCloneError"); stored.set(device.user, structuredClone(device)); },
  removeDevice: async (user: string) => { stored.delete(user); },
}));
const secrets: Uint8Array[] = [];
/** How many entries a secret was tried on, per check. */
let checks: number[] = [];
let worker: "works" | "broken" | "slow" = "works";
let hurry = (): void => {};
vi.mock("../src/vault/client", async () => {
  const cipher = await import("../src/vault/cipher");
  const seen = (secret: () => never) => { const value = secret(); if (!secrets.includes(value)) secrets.push(value); return value; };
  return {
    decryptInWorker: async (encryption: never, secret: () => never) => cipher.decrypt(encryption, seen(secret)),
    encryptInWorker: async (bytes: never, secret: () => never) => cipher.encrypt(bytes, seen(secret)),
    checkInWorker: async (entries: unknown[], secret: () => never) => {
      checks.push(entries.length);
      if (worker === "broken") throw new Error("no memory");
      if (worker === "slow") await new Promise<void>((resolve) => { hurry = resolve; });
      return cipher.tryEntries(entries as never, seen(secret));
    },
    stopWorker: vi.fn(),
  };
});
const userId = "00000000-0000-4000-8000-0000000000aa";
vi.mock("../src/api/session", () => ({ session: () => ({ state: "signed-in", user: { id: userId, username: "john" } }) }));
vi.stubGlobal("indexedDB", {});
vi.stubGlobal("Worker", class {});

const vault = { ...await import("../src/vault/vault"), ...await import("../src/vault/manage") };
const { question } = await import("../src/vault/prove");
const { encrypt } = await import("../src/vault/cipher");
const { startSync, sync } = await import("../src/data/sync");
const { wrapSecret } = await import("../src/vault/wrap");
const fixture = JSON.parse(readFileSync(new URL("../../hub/contracts/portal-hub/v2/fixtures/vault-key-desktop.json", import.meta.url), "utf8"));

let hub: FakeHub;
let enrollments: any[];
let stops: (() => void)[] = [];
const at = "2026-12-21T12:00:00Z";
const STRANGER = "made up by someone else";
const pem = "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----";
const entry = async (name: string, secret: string, patch = {}) => ({ id: crypto.randomUUID(), name, created_at: at, updated_at: at, encryption: await encrypt(utf8(pem), utf8(secret)), ...patch });
const damaged = (encryption?: unknown) => ({ ...structuredClone(fixture.key), id: crypto.randomUUID(), name: "damaged", encryption });
const other = (id: string, patch = {}) => ({ id, device_name: "Pixel", public_key_algorithm: "RSA-OAEP-SHA256", public_key_der_base64: "AAAA", status: "pending", encrypted_secret_base64: null, created_at: at, updated_at: at, approved_at: null, revoked_at: null, ...patch });
const until = (check: () => boolean) => vi.waitFor(() => { if (!check()) throw new Error(`still ${vault.vaultAccess()}`); }, { timeout: 5000, interval: 5 });
const approve = async (enrollment: any, secret = fixture.vault_secret) => Object.assign(enrollment, { status: "approved", encrypted_secret_base64: await wrapSecret(enrollment.public_key_der_base64, utf8(secret)) });
const tell = (enrollment: any) => FakeStream.open(`/api/vault/enrollments/${enrollment.id}/events`)[0]!.say("vault_enrollment", { type: "vault_enrollment", enrollment });
const begin = () => { stops = [startSync(), vault.startVault()]; };
const end = () => { stops.forEach((stop) => stop()); stops = []; };

beforeEach(() => {
  stored.clear();
  secrets.length = 0;
  storage = "works";
  worker = "works";
  checks = [];
  enrollments = [];
  FakeStream.all = [];
  hub = new FakeHub([host(1, { auth: { type: "public_key", key_path: null, vault_key_id: fixture.key.id } }), host(2)]);
  hub.services.vault.payload.keys.push(structuredClone(fixture.key));
  hub.other = (method, path, body) => {
    const [, id, action] = /^\/api\/vault\/enrollments(?:\/([^/?]+))?(?:\/(\w+))?/.exec(path) ?? [];
    if (!id) {
      if (method === "GET") return json({ enrollments });
      enrollments.unshift(other(crypto.randomUUID(), body));
      return json(enrollments[0]);
    }
    const found = enrollments.find((item) => item.id === id);
    if (!found) return json({ error: "vault enrollment was not found" }, 404);
    if (action === "approve") Object.assign(found, { status: "approved", ...body });
    if (action === "revoke") Object.assign(found, { status: "revoked", encrypted_secret_base64: null });
    return json(found);
  };
});
afterEach(end);

/** Ask for access and get it. */
const enter = async (secret?: string) => {
  begin();
  await until(() => vault.vaultAccess() === "none" && sync.ready);
  await vault.requestVaultAccess("Test browser");
  await approve(enrollments[0], secret);
  tell(enrollments[0]);
};
const unlock = async (secret?: string) => {
  await enter(secret);
  await until(() => vault.vaultAccess() === "unlocked");
};
const names = () => ({ opens: question()?.opens.map((item) => item.name), closed: question()?.closed.map((item) => item.name) });

describe("getting access", () => {
  it("asks, waits and unlocks when the approval arrives", async () => {
    begin();
    expect(vault.vaultAccess()).toBe("loading");
    await until(() => vault.vaultAccess() === "none");
    await vault.requestVaultAccess("  Firefox on Linux ");
    expect(vault.vaultAccess()).toBe("pending");
    expect(enrollments[0]).toMatchObject({ device_name: "Firefox on Linux", public_key_algorithm: "RSA-OAEP-SHA256" });
    expect(fromBase64(enrollments[0].public_key_der_base64).length).toBeGreaterThan(400);
    expect(vault.thisDevice()).toBe(enrollments[0].id);
    await expect(vault.privateKey(fixture.key.id)).rejects.toThrow("The vault is locked.");
    await approve(enrollments[0]);
    tell(enrollments[0]);
    await until(() => vault.vaultAccess() === "unlocked");
    expect(FakeStream.open(`/api/vault/enrollments/${enrollments[0].id}/events`)).toHaveLength(0);
    expect(await vault.privateKey(fixture.key.id)).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n/);
  });

  it("finds the approval by itself when the stream is broken", async () => {
    begin();
    await until(() => vault.vaultAccess() === "none");
    await vault.requestVaultAccess("x");
    await approve(enrollments[0]);
    vi.useFakeTimers();
    FakeStream.last.fail();
    await vi.advanceTimersByTimeAsync(6000);
    vi.useRealTimers();
    await until(() => vault.vaultAccess() === "unlocked");
  });

  it("unlocks again after a reload, and wipes the secret at sign-out", async () => {
    await unlock();
    await vault.privateKey(fixture.key.id);
    end();
    expect(vault.vaultAccess()).toBe("loading");
    expect(secrets[0]!.every((byte) => byte === 0)).toBe(true);
    await expect(vault.privateKey(fixture.key.id)).rejects.toThrow("locked");
    expect(stored.size).toBe(1);
    begin();
    await until(() => vault.vaultAccess() === "unlocked");
  });

  it("drops the key and the secret when access was revoked meanwhile", async () => {
    await unlock();
    end();
    enrollments[0].status = "revoked";
    begin();
    await until(() => vault.vaultAccess() === "revoked");
    expect(stored.size).toBe(0);
    await expect(vault.privateKey(fixture.key.id)).rejects.toThrow("locked");
  });

  it("starts over when the Hub does not know the request any more", async () => {
    await unlock();
    end();
    enrollments = [];
    begin();
    await until(() => vault.vaultAccess() === "none");
    expect(stored.size).toBe(0);
  });

  it("does not use the key of another account", async () => {
    stored.set("someone else", { user: "someone else", enrollment: "x", key: {} as never, publicKey: "x" });
    begin();
    await until(() => vault.vaultAccess() === "none");
    expect(vault.thisDevice()).toBeUndefined();
  });

  it("explains an approval that does not fit", async () => {
    begin();
    await until(() => vault.vaultAccess() === "none");
    await vault.requestVaultAccess("x");
    Object.assign(enrollments[0], { status: "approved", encrypted_secret_base64: "AAAA" });
    tell(enrollments[0]);
    await until(() => vault.vaultAccess() === "none");
    expect(vault.vaultProblem()).toMatch(/does not fit/);
  });

  it("reports a browser that cannot store keys, without leaving a request", async () => {
    storage = "missing";
    begin();
    await until(() => vault.vaultAccess() === "unsupported");
    end();
    storage = "read-only";
    begin();
    await until(() => vault.vaultAccess() === "none");
    await expect(vault.requestVaultAccess("x")).rejects.toThrow(/Private windows/);
    expect(vault.vaultAccess()).toBe("unsupported");
    expect(enrollments).toHaveLength(0);
  });

  it("forgets", async () => {
    await unlock();
    await vault.forgetVaultAccess();
    expect(vault.vaultAccess()).toBe("none");
    expect(stored.size).toBe(0);
    expect(enrollments[0].status).toBe("revoked");
  });

  it("notices a revocation when the tab comes back", async () => {
    await unlock();
    enrollments[0].status = "revoked";
    vi.useFakeTimers({ now: Date.now() + 120_000, toFake: ["Date"] });
    page.dispatchEvent(new Event("visibilitychange"));
    vi.useRealTimers();
    await until(() => vault.vaultAccess() === "revoked");
  });
});

describe("a secret that is not the vault's", () => {
  const ask = async () => {
    begin();
    await until(() => vault.vaultAccess() === "none");
    await vault.requestVaultAccess("x");
  };

  it("does not open the vault, and leaves no approved device behind", async () => {
    await ask();
    await approve(enrollments[0], STRANGER);
    tell(enrollments[0]);
    await until(() => vault.vaultAccess() === "none");
    expect(vault.vaultProblem()).toMatch(/does not open your vault/);
    await until(() => enrollments[0].status === "revoked");
    expect(stored.size).toBe(0);
    expect(secrets.every((secret) => secret.every((byte) => byte === 0))).toBe(true);
    await expect(vault.privateKey(fixture.key.id)).rejects.toThrow("locked");
    await vault.requestVaultAccess("x");
    expect(vault.vaultProblem()).toBeUndefined();
  });

  it("does not open an entry that holds another key than it names", async () => {
    hub.services.vault.payload.keys[0].fingerprint = "SHA256:other";
    await ask();
    await approve(enrollments[0]);
    tell(enrollments[0]);
    await until(() => vault.vaultAccess() === "none");
    expect(vault.vaultProblem()).toMatch(/does not open your vault/);
  });

  it("is refused as well when many entries are there", async () => {
    hub.services.vault.payload = { keys: [fixture.key, await entry("second", "mine")], secrets: [await entry("tv", "mine", { kind: "vnc_password" })] };
    await enter(STRANGER);
    await until(() => enrollments[0]?.status === "revoked");
    expect(vault.vaultAccess()).toBe("none");
    expect(checks).toEqual([3]);
  });

  it("waits for the profile it is tried on", async () => {
    hub.before = (_, path) => (path === "/api/sync/v2" ? json({ error: "busy" }, 500) : undefined);
    begin();
    await until(() => vault.vaultAccess() === "none");
    await vault.requestVaultAccess("x");
    await approve(enrollments[0]);
    tell(enrollments[0]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(vault.vaultAccess()).toBe("pending");
    hub.before = () => undefined;
    hub.tell();
    await until(() => vault.vaultAccess() === "unlocked");
  });

  it("is not suspected when the check itself did not run", async () => {
    worker = "broken";
    await ask();
    await approve(enrollments[0]);
    tell(enrollments[0]);
    await until(() => vault.vaultProblem() !== undefined);
    expect(vault.vaultProblem()).toMatch(/could not start/);
    expect(stored.size).toBe(1);
    worker = "works";
    await vault.refreshVaultDevices();
    expect(vault.vaultAccess()).toBe("unlocked");
    expect(vault.vaultProblem()).toBeUndefined();
  });
});

describe("trying an approval on the whole vault", () => {
  const add = (...keys: unknown[]) => hub.services.vault.payload.keys.push(...keys);

  it("asks nothing when all entries open, and tries them once", async () => {
    add(...await Promise.all(["b", "c", "d", "e", "f", "g"].map((name) => entry(name, fixture.vault_secret))));
    hub.services.vault.payload.secrets = [await entry("tv", fixture.vault_secret, { kind: "vnc_password" })];
    await unlock();
    expect(checks).toEqual([8]);
    end();
    begin();
    await until(() => vault.vaultAccess() === "unlocked");
    expect(checks).toEqual([8]);
  });

  // The attack: a stolen sign-in adds one entry and approves with the secret of that entry.
  it("does not unlock for a stranger who added one entry of their own", async () => {
    hub.services.vault.payload.secrets = [await entry("tv", STRANGER, { kind: "vnc_password", created_at: "2030-01-01T00:00:00Z" })];
    await enter(STRANGER);
    await until(() => vault.vaultAccess() === "doubt");
    expect(names()).toEqual({ opens: ["tv"], closed: [fixture.key.name] });
    await expect(vault.privateKey(fixture.key.id)).rejects.toThrow("locked");
    await expect(vault.addVaultKey("work", pem)).rejects.toThrow("locked");
    const phone = other("phone");
    await expect(vault.approveDevice(phone)).rejects.toThrow("locked");
    expect(secrets.every((secret) => secret.every((byte) => byte === 0))).toBe(true);
    expect(stored.get(userId)!.proven).toBeUndefined();
    // Looking again changes nothing and takes no new check.
    await vault.refreshVaultDevices();
    expect(vault.vaultAccess()).toBe("doubt");
    expect(checks).toEqual([2]);

    await vault.refuseVaultAccess();
    expect(vault.vaultAccess()).toBe("none");
    expect(vault.vaultProblem()).toMatch(/You refused/);
    expect(enrollments[0]).toMatchObject({ status: "revoked", encrypted_secret_base64: null });
    expect(stored.size).toBe(0);
    end();
    begin();
    await until(() => vault.vaultAccess() === "none");
  });

  it.each([["missing", undefined], ["null", null], ["empty", {}], ["text", "x"], ["incomplete", { ...fixture.key.encryption, kdf: null }], ["changed", { ...fixture.key.encryption, ciphertext_base64: "AAAA" + fixture.key.encryption.ciphertext_base64.slice(4) }]])("asks about a damaged entry: %s", async (_, encryption) => {
    const broken = damaged(encryption);
    add(broken);
    await enter();
    await until(() => vault.vaultAccess() === "doubt");
    expect(names()).toEqual({ opens: [fixture.key.name], closed: ["damaged"] });
    // Asked again after a reload, until the owner decides. That is remembered.
    end();
    begin();
    await until(() => vault.vaultAccess() === "doubt");
    await vault.acceptVaultAccess(question()!.approval);
    expect(vault.vaultAccess()).toBe("unlocked");
    end();
    begin();
    await until(() => vault.vaultAccess() === "unlocked");
    expect(await vault.privateKey(fixture.key.id)).toMatch(/^-----BEGIN OPENSSH/);
    await expect(vault.privateKey(broken.id)).rejects.toThrow(/^This key (is damaged|does not open)/);
    await vault.revokeDevice(vault.thisDevice()!);
    expect(vault.vaultAccess()).toBe("revoked");
    expect(stored.size).toBe(0);
  });

  it("copes with entries that are no entries", async () => {
    Object.assign(hub.services.vault.payload, { secrets: [null, 5] });
    await enter();
    await until(() => vault.vaultAccess() === "doubt");
    expect(question()!.closed).toHaveLength(2);
  });

  it("opens by itself once the damaged entry is gone, and tries only what changed", async () => {
    add(damaged());
    await enter();
    await until(() => vault.vaultAccess() === "doubt");
    hub.change("vault", (draft) => { draft.keys.pop(); });
    await until(() => vault.vaultAccess() === "unlocked");
    expect(checks).toEqual([2]);
  });

  it("asks about each new approval", async () => {
    add(damaged());
    await enter();
    await until(() => vault.vaultAccess() === "doubt");
    await vault.acceptVaultAccess(question()!.approval);
    await vault.requestVaultAccess("again");
    await approve(enrollments[0], STRANGER);
    tell(enrollments[0]);
    await until(() => enrollments[0].status === "revoked");
    expect(vault.vaultAccess()).toBe("none");
    expect(checks).toEqual([2, 2]);
  });

  it("does not accept another approval than the one it asked about", async () => {
    add(await entry("theirs", STRANGER));
    await enter();
    await until(() => vault.vaultAccess() === "doubt");
    const { approval } = question()!;
    await approve(enrollments[0], STRANGER);
    await vault.refreshVaultDevices();
    await vault.acceptVaultAccess(approval);
    expect(vault.vaultAccess()).toBe("doubt");
    expect(names()).toEqual({ opens: ["theirs"], closed: [fixture.key.name] });
  });

  it("stays unlocked when an entry that does not open appears later, and says so when it is used", async () => {
    await unlock();
    const late = await entry("late", STRANGER);
    hub.change("vault", (draft) => { draft.keys.push(late, damaged()); });
    await until(() => sync.services.vault.payload.keys.length === 3);
    await vault.refreshVaultDevices();
    expect(vault.vaultAccess()).toBe("unlocked");
    await expect(vault.privateKey(late.id)).rejects.toThrow("This key does not open with the vault access of this browser.");
    await expect(vault.privateKey(sync.services.vault.payload.keys[2]!.id)).rejects.toThrow("This key is damaged.");
    expect(await vault.privateKey(fixture.key.id)).toMatch(/^-----BEGIN OPENSSH/);
  });

  it("says that it is checking when that takes long, and looks at what came in meanwhile", async () => {
    worker = "slow";
    await enter();
    expect(vault.vaultAccess()).toBe("pending");
    await until(() => vault.vaultAccess() === "checking");
    const waiting = vi.fn(), shown = vi.fn();
    void vault.vaultSettled().then(waiting);
    await vault.vaultSettled(true).then(shown);
    expect(shown).toHaveBeenCalled();
    expect(waiting).not.toHaveBeenCalled();
    hub.change("vault", (draft) => { draft.keys.push(damaged()); });
    await until(() => sync.services.vault.payload.keys.length === 2);
    worker = "works";
    hurry();
    await until(() => vault.vaultAccess() === "doubt");
    expect(checks).toEqual([1, 1]);
    expect(waiting).toHaveBeenCalled();
  });

  it("stops at sign-out", async () => {
    worker = "slow";
    await enter();
    await until(() => checks.length === 1);
    end();
    hurry();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(vault.vaultAccess()).toBe("loading");
    expect(secrets.every((secret) => secret.every((byte) => byte === 0))).toBe(true);
  });
});

describe("a vault without keys", () => {
  beforeEach(() => { hub.services.vault.payload = { keys: [], secrets: [] }; });
  const fill = (...keys: unknown[]) => hub.change("vault", (draft) => { draft.keys.push(...keys); });

  it("gives a browser nothing to do, and opens when the first key fits", async () => {
    await enter();
    await until(() => vault.vaultAccess() === "empty");
    expect(checks).toEqual([]);
    await expect(vault.addVaultKey("work", pem)).rejects.toThrow("The first key is added in Portal");
    await expect(vault.approveDevice(other("phone"))).rejects.toThrow("locked");
    fill(structuredClone(fixture.key));
    await until(() => vault.vaultAccess() === "unlocked");
    expect(checks).toEqual([1]);
    await vault.addVaultKey("work", pem);
    expect(hub.services.vault.payload.keys).toHaveLength(2);
  });

  it("turns a stranger's approval down when the first key arrives, also after a reload", async () => {
    await enter(STRANGER);
    await until(() => vault.vaultAccess() === "empty");
    end();
    begin();
    await until(() => vault.vaultAccess() === "empty");
    fill(structuredClone(fixture.key));
    await until(() => enrollments[0].status === "revoked");
    expect(vault.vaultAccess()).toBe("none");
    expect(vault.vaultProblem()).toMatch(/does not open your vault/);
  });

  it("is not opened by a password that a stranger put there", async () => {
    hub.services.vault.payload.secrets = [await entry("tv", STRANGER, { kind: "vnc_password" })];
    await enter(STRANGER);
    await until(() => vault.vaultAccess() === "empty");
    fill(structuredClone(fixture.key));
    await until(() => vault.vaultAccess() === "doubt");
    expect(names()).toEqual({ opens: ["tv"], closed: [fixture.key.name] });
  });

  it("forgets the proof when the last key goes: the next one can come with a new secret", async () => {
    fill(structuredClone(fixture.key));
    await unlock();
    await vault.deleteVaultKey(fixture.key.id);
    await until(() => vault.vaultAccess() === "empty");
    expect(secrets.every((secret) => secret.every((byte) => byte === 0))).toBe(true);
    fill(await entry("new", "a new secret"));
    await until(() => enrollments[0].status === "revoked");
    expect(vault.vaultAccess()).toBe("none");
  });
});

describe("another tab", () => {
  it("that gives up access makes connecting wait, not fail as locked", async () => {
    await unlock();
    const tab = new BroadcastChannel("portal-vault");
    tab.postMessage("changed");
    await until(() => vault.vaultAccess() === "loading");
    expect(await vault.privateKey(fixture.key.id)).toMatch(/^-----BEGIN OPENSSH/);
    stored.clear();
    tab.postMessage("changed");
    await until(() => vault.vaultAccess() === "none");
    tab.close();
  });

  it("follows what was decided here", async () => {
    hub.services.vault.payload.keys.push(damaged());
    const tab = new BroadcastChannel("portal-vault");
    await enter();
    await until(() => vault.vaultAccess() === "doubt");
    let decided: string | undefined;
    tab.onmessage = () => { decided = stored.get(userId)?.proven ?? "nothing stored"; };
    const { approval } = question()!;
    await vault.acceptVaultAccess(approval);
    await until(() => decided !== undefined);
    expect(decided).toBe(approval);
    tab.close();
  });
});

describe("devices", () => {
  it("knows the code of this browser itself and drops a request that was tampered with", async () => {
    begin();
    await until(() => vault.vaultAccess() === "none");
    await vault.requestVaultAccess("x");
    const mine = enrollments[0].public_key_der_base64;
    expect(vault.thisDeviceKey()).toBe(mine);
    enrollments[0].public_key_der_base64 = "AAAA";
    await vault.refreshVaultDevices();
    expect(vault.vaultAccess()).toBe("none");
    expect(vault.vaultProblem()).toMatch(/another code/);
    expect(enrollments[0].status).toBe("revoked");
  });

  it("gives the secret only to the key that was reviewed", async () => {
    await unlock();
    enrollments.unshift(other("phone"));
    await vault.refreshVaultDevices();
    const [reviewed] = vault.vaultDevices();
    enrollments[0].public_key_der_base64 = enrollments[1].public_key_der_base64;
    await expect(vault.approveDevice(reviewed!)).rejects.toThrow("changed while you looked");
    expect(enrollments[0].status).toBe("pending");
  });

  it("counts the devices that wait, at the start and when the page comes back", async () => {
    enrollments.push(other("phone"), other("old", { status: "revoked" }));
    begin();
    await until(() => vault.waitingDevices() === 1);
    await vault.requestVaultAccess("x");
    await vault.refreshVaultDevices();
    expect(vault.waitingDevices()).toBe(1);
    enrollments.push(other("tablet"));
    page.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(vault.waitingDevices()).toBe(1);
    vi.useFakeTimers({ now: Date.now() + 120_000, toFake: ["Date"] });
    page.dispatchEvent(new Event("visibilitychange"));
    vi.useRealTimers();
    await until(() => vault.waitingDevices() === 2);
  });

  it("approves and revokes", async () => {
    await unlock();
    const phone = await import("../src/vault/wrap").then(({ createKey }) => createKey());
    enrollments.unshift(other("phone", { public_key_der_base64: phone.publicKey }));
    await vault.refreshVaultDevices();
    expect(vault.vaultDevices().map((item) => item.id)).toEqual(["phone", vault.thisDevice()]);
    const [reviewed] = vault.vaultDevices();
    await vault.approveDevice(reviewed!);
    expect(vault.vaultDevices()[0]!.status).toBe("approved");
    const { openStored } = await import("../src/vault/wrap");
    expect(new TextDecoder().decode(await openStored(phone.stored, enrollments[0].encrypted_secret_base64))).toBe(fixture.vault_secret);
    await expect(vault.approveDevice(reviewed!)).rejects.toThrow("already approved");
    await vault.revokeDevice("phone");
    expect(vault.vaultDevices()[0]!.status).toBe("revoked");
    expect(vault.vaultAccess()).toBe("unlocked");
    await vault.revokeDevice(vault.thisDevice()!);
    expect(vault.vaultAccess()).toBe("revoked");
  });
});

describe("keys", () => {
  it("adds, renames and deletes", async () => {
    await unlock();
    await expect(vault.addVaultKey(" ", pem)).rejects.toThrow("Enter a name.");
    await expect(vault.addVaultKey("copy", await vault.privateKey(fixture.key.id))).rejects.toThrow(`already in the vault as ${fixture.key.name}`);
    await vault.addVaultKey(" work ", pem);
    const added = hub.services.vault.payload.keys[1];
    // The desktop leaves unknown details out; null would come back as a change.
    expect(Object.keys(added)).toEqual(["id", "name", "created_at", "updated_at", "encryption"]);
    expect(added.name).toBe("work");
    expect(await vault.privateKey(added.id)).toBe(pem + "\n");
    await vault.renameVaultKey(added.id, "office");
    expect(hub.services.vault.payload.keys[1].name).toBe("office");
    expect(hub.services.vault.payload.keys[0]).toEqual(fixture.key);
    await vault.deleteVaultKey(added.id);
    expect(hub.services.vault.payload.keys).toHaveLength(1);
    expect(vault.hostsUsingKey(fixture.key.id).map((item) => item.name)).toEqual(["host-1"]);
  });
});

it("suggests a name for this browser", () => {
  const name = (agent: string, touch = 0) => vault.defaultDeviceName(agent, touch);
  expect(name("Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0")).toBe("Firefox on Linux");
  expect(name("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0")).toBe("Edge on Windows");
  const safari = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
  expect(name(safari)).toBe("Safari on Mac");
  expect(name(safari, 5)).toBe("Safari on iPad");
  expect(name("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0 Mobile/15E148 Safari/604.1")).toBe("Chrome on iPhone");
  expect(name("Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36")).toBe("Chrome on Android");
  expect(name("curl")).toBe("Browser");
});
