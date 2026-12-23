import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./browser";
import { FakeServer, FakeStream, host, json } from "./fake-server";
import { FakePasskey, wallet } from "./passkey";
import type { PasskeyKey } from "../src/vault/passkey";
import type { StoredKey } from "../src/vault/store";
import { utf8 } from "../src/vault/bytes";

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
const seen = (secret: () => never) => { const value = secret(); if (!secrets.includes(value)) secrets.push(value); return value; };
vi.mock("../src/vault/client", async () => {
  const cipher = await import("../src/vault/cipher");
  class ClosedKey extends Error {}
  return {
    ClosedKey,
    decryptInWorker: (entry: never, secret: () => never) => cipher.openEntry(entry, seen(secret)).catch((error) => { throw error instanceof cipher.WrongSecret ? new ClosedKey(error.message) : error; }),
    checkInWorker: async (entries: unknown[], secret: () => never) => { checks += entries.length; const answers = await cipher.tryEntries(entries as never, seen(secret)); await held; return answers; },
    stopWorker: vi.fn(),
  };
});
vi.mock("../src/vault/encrypt", async () => {
  const cipher = await import("../src/vault/cipher");
  return {
    encryptInWorker: async (bytes: never, secret: () => never) => cipher.encrypt(bytes, seen(secret)),
    publicPartInWorker: async (entry: never, secret: () => never) => cipher.publicPart(entry, seen(secret)),
  };
});
const user = "00000000-0000-4000-8000-0000000000aa";
let fresh: PasskeyKey | null | undefined;
vi.mock("../src/api/session", () => ({
  session: () => ({ state: "signed-in", user: { id: user, username: "john" } }),
  takePasskeyKey: () => { const key = fresh; fresh = undefined; return key; },
}));

const vault = { ...await import("../src/vault/vault"), ...await import("../src/vault/manage"), ...await import("../src/vault/closed"), ...await import("../src/vault/entries") };
const { ClosedKey } = await import("../src/vault/client");
const { decrypt, encrypt } = await import("../src/vault/cipher");
const { secretId, seal } = await import("../src/vault/passkey");
const { startSync, sync } = await import("../src/data/sync");
const locked = JSON.parse(readFileSync(new URL("../../server/contracts/v2/fixtures/vault-key.json", import.meta.url), "utf8"));
const keyFile = new TextDecoder().decode(await decrypt(locked.key.encryption, utf8(locked.vault_secret)));
const pem = "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----";

let server: FakeServer;
/** What the server has for each passkey, with its rules. */
let copies: Map<string, { sealed_secret: string; secret_id: string } | undefined>;
let phone: FakePasskey, laptop: FakePasskey;
let stops: (() => void)[] = [];
const until = (check: () => boolean) => vi.waitFor(() => { if (!check()) throw new Error(`still ${vault.vaultAccess()}: ${vault.vaultProblem()}`); }, { timeout: 5000, interval: 5 });
const put = (id: string, copy: { sealed_secret: string; secret_id: string }) => {
  if (!copies.has(id)) return json({ error: "passkey was not found" }, 404);
  if (copies.get(id) || [...copies.values()].some((item) => item && item.secret_id !== copy.secret_id)) return json({ error: "taken" }, 409);
  copies.set(id, copy);
  return new Response(null, { status: 204 });
};
const begin = async () => {
  stops = [startSync(), vault.startVault()];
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
  FakeStream.all = [];
  phone = new FakePasskey("cGhvbmU");
  laptop = new FakePasskey("bGFwdG9w");
  Object.assign(wallet, { passkeys: [phone], asked: [], wait: undefined });
  copies = new Map([[phone.id, undefined]]);
  server = new FakeServer([host(1, { auth: { type: "public_key", vault_key_id: locked.key.id } }), host(2)]);
  server.other = (method, path, body) => {
    const passkey = /^\/api\/vault\/passkeys(?:\/(.+))?$/.exec(path);
    if (passkey && method === "DELETE") {
      if (server.services.vault.payload.keys.length) return json({ error: "the vault is not empty" }, 409);
      for (const id of copies.keys()) copies.set(id, undefined);
      return new Response(null, { status: 204 });
    }
    if (passkey) return passkey[1] ? put(passkey[1], body) : json({ passkeys: [...copies].map(([credential_id, copy]) => ({ credential_id, sealed_secret: copy?.sealed_secret ?? null })) });
    return json({ error: "not found" }, 404);
  };
});
afterEach(signOut);

describe("the passkey opens the vault", () => {
  it("at the first sign-in, which also makes the vault's secret", async () => {
    await signIn(phone);
    expect(vault.vaultAccess()).toBe("unlocked");
    expect(vault.vaultProblem()).toBeUndefined();
    await vault.addVaultKey("work", pem);
    const [key] = server.services.vault.payload.keys;
    expect(await vault.privateKey(key.id)).toBe(pem + "\n");
    expect(wallet.asked).toHaveLength(0);
    const secret = new TextDecoder().decode(secrets[0]);
    expect(Buffer.from(secret, "base64")).toHaveLength(32);
    // Nothing that opens the vault goes to the server.
    const sent = JSON.stringify(server.requests);
    expect(sent).toContain(copies.get(phone.id)!.sealed_secret);
    for (const value of [phone.answer(), secret, Buffer.from(secret).toString("base64"), Buffer.from(phone.answer(), "base64").toString("base64url")]) expect(sent).not.toContain(value);
  });

  it("and again after a reload, without a question", async () => {
    await signIn(phone);
    await vault.addVaultKey("work", pem);
    const { id } = server.services.vault.payload.keys[0];
    expect(stored.get(user)!.key.extractable).toBe(false);
    await reload();
    expect(vault.vaultAccess()).toBe("unlocked");
    expect(await vault.privateKey(id)).toBe(pem + "\n");
    expect(wallet.asked).toHaveLength(0);
  });

  it("until sign-out, which leaves nothing behind", async () => {
    await signIn(phone);
    await vault.addVaultKey("work", pem);
    const { id } = server.services.vault.payload.keys[0];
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
    const { id } = server.services.vault.payload.keys[0];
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
    server.before = (method, path) => { if (method === "PUT" && path.startsWith("/api/vault/passkeys/") && !copies.get(phone.id)) copies.set(phone.id, copy); return undefined; };
    await signIn(phone);
    expect(vault.vaultAccess()).toBe("unlocked");
    expect(copies.get(phone.id)).toBe(copy);
    await vault.addVaultKey("work", pem);
    expect(new TextDecoder().decode(await decrypt(server.services.vault.payload.keys[0].encryption, utf8("made in the other browser")))).toBe(pem + "\n");
  });

  it("once the server is back, still without a question", async () => {
    await signIn(phone);
    server.before = (_, path) => (path === "/api/vault/passkeys" ? json({ error: "The server is busy." }, 503) : undefined);
    await reload();
    expect(vault.vaultAccess()).toBe("locked");
    expect(vault.vaultProblem()).toMatch(/busy/);
    await expect(vault.unlockVault()).rejects.toThrow(/busy/);
    server.before = () => undefined;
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
    expect(await vault.privateKey(server.services.vault.payload.keys[0].id)).toBe(pem + "\n");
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
  /** The server has a new passkey, and another browser made a new secret with it. */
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
    expect(new TextDecoder().decode(await decrypt(server.services.vault.payload.keys[1].encryption, utf8("the secret after the reset")))).toBe(pem + "\n");
    expect(secrets[0]!.every((byte) => byte === 0)).toBe(true);
    expect(stored.get(user)!.credential).toBe(laptop.id);
    await expect(vault.privateKey(server.services.vault.payload.keys[0].id)).rejects.toBeInstanceOf(ClosedKey);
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
  const key = server.services.vault.payload.keys[0];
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
    expect(server.services.vault.payload.keys).toHaveLength(0);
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

/** Encrypted with another secret, like every key that was there before a passkey reset. */
describe("a key that the passkey does not open", () => {
  beforeEach(async () => {
    server.services.vault.payload.keys.push(structuredClone(locked.key));
    await signIn(phone);
  });

  it("is found, and says what helps when it is used", async () => {
    await vault.addVaultKey("work", pem);
    await vault.findClosed(vault.vaultKeys());
    expect(sync.services.vault.payload.keys.map(vault.isClosed)).toEqual([true, false]);
    await vault.findClosed(vault.vaultKeys());
    expect(checks).toBe(2);
    await expect(vault.privateKey(locked.key.id)).rejects.toBeInstanceOf(ClosedKey);
    await expect(vault.privateKey(locked.key.id)).rejects.toThrow(/added before a passkey reset/);
    // The next sign-in can have another secret.
    signOut();
    expect(vault.isClosed(locked.key)).toBe(false);
  });

  it("opens with the passkey once its key file was chosen, and hosts go on using it", async () => {
    await vault.findClosed(vault.vaultKeys());
    await vault.reopenVaultKey(locked.key, keyFile);
    const [key, ...more] = server.services.vault.payload.keys;
    expect(more).toEqual([]);
    expect(key).toEqual({ ...locked.key, encryption: key.encryption, updated_at: key.updated_at });
    expect(key.encryption).not.toEqual(locked.key.encryption);
    expect(await vault.privateKey(locked.key.id)).toBe(keyFile);
    expect(vault.isClosed(vault.vaultKeys()[0]!)).toBe(false);
    expect(vault.hostsUsingKey(locked.key.id).map((item) => item.name)).toEqual(["host-1"]);
    // Again changes nothing.
    await vault.reopenVaultKey(locked.key, keyFile);
    expect(server.services.vault.payload.keys).toEqual([key]);
  });

  it("does not take another key or a file that names no key", async () => {
    await expect(vault.reopenVaultKey({ ...locked.key, fingerprint: "SHA256:other" }, keyFile)).rejects.toThrow("This is another key.");
    await expect(vault.reopenVaultKey(locked.key, pem)).rejects.toThrow(/older format/);
    expect(server.services.vault.payload.keys).toEqual([locked.key]);
  });

  it("gets the fingerprint that was missing", async () => {
    const { fingerprint, public_key, algorithm, ...bare } = locked.key;
    server.change("vault", (draft) => { draft.keys = [bare]; });
    await until(() => !sync.services.vault.payload.keys[0]!.fingerprint);
    await vault.reopenVaultKey(bare, keyFile);
    const [first] = server.services.vault.payload.keys;
    expect(first).toMatchObject({ id: locked.key.id, fingerprint, public_key, algorithm });
    expect(await vault.privateKey(bare.id)).toBe(keyFile);
  });

  it("is not mixed up with another key in the vault that has no fingerprint", async () => {
    const other = { ...locked.key, id: "other", name: "office", fingerprint: undefined, public_key: undefined };
    server.change("vault", (draft) => { draft.keys.push(other); });
    await until(() => sync.services.vault.payload.keys.length === 2);
    await expect(vault.reopenVaultKey(other, keyFile)).rejects.toThrow(`This is the file of ${locked.key.name}, which is in the vault too. Choose the file of office.`);
    expect(server.services.vault.payload.keys).toHaveLength(2);
    expect(vault.vaultKeys()).toHaveLength(2);
  });

  it("is used for what it is, not for what the vault says", async () => {
    await vault.reopenVaultKey(locked.key, keyFile);
    // Someone with a stolen login passes one key of the owner off as another.
    server.change("vault", (draft) => { draft.keys[0].fingerprint = "SHA256:x"; });
    await until(() => sync.services.vault.payload.keys[0]!.fingerprint === "SHA256:x");
    await expect(vault.privateKey(locked.key.id)).rejects.toThrow(/not the key that the vault says/);
  });

  it("is not added a second time", async () => {
    await vault.addVaultKey("the same key", keyFile);
    expect(vault.vaultKeys().map((key) => key.name)).toEqual([locked.key.name]);
    expect(await vault.privateKey(locked.key.id)).toBe(keyFile);
    await expect(vault.addVaultKey("once more", keyFile)).rejects.toThrow(`already in the vault as ${locked.key.name}`);
    expect(server.services.vault.payload.keys).toHaveLength(1);
  });

  it("is not mixed up with a damaged one", async () => {
    server.change("vault", (draft) => { draft.keys.push({ ...structuredClone(locked.key), id: "damaged", fingerprint: "SHA256:damaged", encryption: undefined }); });
    await until(() => sync.services.vault.payload.keys.length === 2);
    const error = await vault.privateKey("damaged").catch((error) => error);
    expect(error).not.toBeInstanceOf(ClosedKey);
    expect(error.message).toMatch(/is damaged/);
  });
});

describe("a new vault", () => {
  beforeEach(() => { server.services.vault.payload = { keys: [structuredClone(locked.key)] }; });

  it("removes everything and gets a new secret, without a question", async () => {
    await signIn(phone);
    await vault.addVaultKey("work", pem);
    const before = copies.get(phone.id)!;
    await vault.startNewVault();
    expect(server.services.vault.payload).toEqual({ keys: [] });
    expect(vault.vaultAccess()).toBe("unlocked");
    expect(copies.get(phone.id)!.secret_id).not.toBe(before.secret_id);
    expect(secrets[0]!.every((byte) => byte === 0)).toBe(true);
    await vault.addVaultKey("again", keyFile);
    const [key] = server.services.vault.payload.keys;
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
    expect(server.services.vault.payload.keys).toHaveLength(0);
    expect(vault.vaultAccess()).toBe("locked");
    expect(wallet.asked).toHaveLength(0);
    await vault.unlockVault();
    expect(vault.vaultAccess()).toBe("unlocked");
  });

  it("does not take what another device adds at that moment", async () => {
    await signIn(phone);
    const before = copies.get(phone.id);
    const late = { ...structuredClone(locked.key), id: "late", name: "late", fingerprint: "SHA256:late" };
    let added = false;
    server.before = (method, path) => { if (method === "PUT" && path === "/api/sync/v2" && !added) { added = true; server.change("vault", (draft) => { draft.keys.push(late); }); } return undefined; };
    await expect(vault.startNewVault()).rejects.toThrow(/not empty/);
    expect(server.services.vault.payload.keys.map((key: any) => key.id)).toEqual(["late"]);
    expect(copies.get(phone.id)).toBe(before);
    expect(vault.vaultAccess()).toBe("unlocked");
  });

  it("still says that the passkey can't open it", async () => {
    const old = new FakePasskey(phone.id, false);
    await signIn(old);
    await vault.startNewVault();
    expect(server.services.vault.payload.keys).toHaveLength(0);
    expect(vault.vaultAccess()).toBe("locked");
    expect(vault.passkeyCannotOpen()).toBe(true);
  });
});

describe("keys", () => {
  it("adds, renames and deletes", async () => {
    server.services.vault.payload.keys.push({ ...structuredClone(locked.key), encryption: await encrypt(utf8(pem), utf8("x")) });
    await signIn(phone);
    await expect(vault.addVaultKey(" ", pem)).rejects.toThrow("Enter a name.");
    await vault.addVaultKey(" work ", pem);
    const added = server.services.vault.payload.keys[1];
    // Unknown details are left out.
    expect(Object.keys(added)).toEqual(["id", "name", "created_at", "updated_at", "encryption"]);
    expect(added.name).toBe("work");
    const before = structuredClone(server.services.vault.payload.keys[0]);
    await vault.renameVaultKey(added.id, "office");
    expect(server.services.vault.payload.keys[1].name).toBe("office");
    expect(server.services.vault.payload.keys[0]).toEqual(before);
    await vault.deleteVaultKey(added.id);
    expect(server.services.vault.payload.keys).toHaveLength(1);
    await expect(vault.privateKey(added.id)).rejects.toThrow("no longer in the vault");
  });
});

it("takes the public key from the private key, not from the list", async () => {
  await signIn(phone);
  const id = await vault.addVaultKey("work", keyFile);
  const { publicPartInWorker } = await import("../src/vault/encrypt");
  const part = async (patch: object) => publicPartInWorker({ ...vault.vaultKey(id)!, ...patch }, vault.currentSecret);
  expect(await part({})).toEqual({ public_key: locked.key.public_key, fingerprint: locked.key.fingerprint, algorithm: locked.key.algorithm });
  // Somebody with a stolen login wrote their own key there, to be put on a host by the owner.
  expect((await part({ public_key: "ssh-ed25519 AAAAevil" })).public_key).toBe(locked.key.public_key);
  await expect(part({ fingerprint: "SHA256:evil" })).rejects.toThrow(/not the key that the vault says/);
  const old = await vault.addVaultKey("old", pem);
  await expect(publicPartInWorker({ encryption: vault.vaultKey(old)!.encryption }, vault.currentSecret)).rejects.toThrow(/can't see its public key/);
});
