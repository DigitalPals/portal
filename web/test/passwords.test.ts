import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./browser";
import { FakeServer, FakeStream, host, json } from "./fake-server";
import { FakePasskey, wallet } from "./passkey";
import type { Host } from "../src/api/types";
import type { PasskeyKey } from "../src/vault/passkey";
import { utf8 } from "../src/vault/bytes";

// The passwords of the vault, with the real encryption. A file of its own next to
// vault.test.ts, because that takes a tenth of a second each time.

const secrets: Uint8Array[] = [];
vi.mock("../src/vault/store", () => ({ loadKey: async () => undefined, saveKey: async () => {}, clearKeys: async () => {} }));
/** The secret itself, to see that it is wiped at the end. */
const seen = (secret: () => never) => { const value = secret(); if (!secrets.includes(value)) secrets.push(value); return value; };
/** As the worker tells what went wrong. */
const told = async (error: unknown) => {
  const [{ WrongSecret }, { ClosedKey }] = await Promise.all([import("../src/vault/cipher"), import("../src/vault/client")]);
  throw error instanceof WrongSecret ? new ClosedKey(error.message) : error;
};
vi.mock("../src/vault/client", async () => {
  const cipher = await import("../src/vault/cipher");
  return {
    ClosedKey: class extends Error {},
    decryptInWorker: async (entry: never, secret: () => never) => cipher.openEntry(entry, seen(secret)).catch(told),
    checkInWorker: async (entries: never, secret: () => never) => cipher.tryEntries(entries, seen(secret)),
    stopWorker: vi.fn(),
  };
});
vi.mock("../src/vault/encrypt", async () => {
  const cipher = await import("../src/vault/cipher");
  return {
    encryptInWorker: async (bytes: never, secret: () => never) => cipher.encrypt(bytes, seen(secret)),
    sealInWorker: async (label: never, password: never, before: never, secret: () => never) => cipher.sealPassword(label, password, before, seen(secret)).catch(told),
  };
});
let fresh: PasskeyKey | undefined;
vi.mock("../src/api/session", () => ({
  session: () => ({ state: "signed-in", user: { id: "john", username: "john" } }),
  takePasskeyKey: () => { const key = fresh; fresh = undefined; return key; },
}));

const vault = { ...await import("../src/vault/vault"), ...await import("../src/vault/manage"), ...await import("../src/vault/closed"), ...await import("../src/vault/entries"), ...await import("../src/vault/passwords") };
const { ClosedKey } = await import("../src/vault/client");
const { decrypt, encrypt } = await import("../src/vault/cipher");
const { secretId, seal } = await import("../src/vault/passkey");
const { edit, startSync, sync } = await import("../src/data/sync");
const locked = JSON.parse(readFileSync(new URL("../../server/contracts/v2/fixtures/vault-key.json", import.meta.url), "utf8"));
const pem = "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----";

let server: FakeServer;
/** What the server has for each passkey. */
let copies: Map<string, { sealed_secret: string; secret_id: string } | undefined>;
let phone: FakePasskey, laptop: FakePasskey;
let stops: (() => void)[] = [];
const until = (check: () => boolean) => vi.waitFor(() => { if (!check()) throw new Error("not yet"); }, { timeout: 5000, interval: 5 });
const begin = async () => {
  stops = [startSync(), vault.startVault()];
  await until(() => vault.vaultAccess() !== "loading" && Boolean(sync.ready));
};
const signIn = async (passkey: FakePasskey) => { fresh = await passkey.key(); await begin(); };
const signOut = () => { stops.forEach((stop) => stop()); stops = []; };
const wiped = () => secrets.length > 0 && secrets.every((secret) => secret.every((byte) => byte === 0));

beforeEach(() => {
  secrets.length = 0;
  FakeStream.all = [];
  phone = new FakePasskey("cGhvbmU");
  laptop = new FakePasskey("bGFwdG9w");
  Object.assign(wallet, { passkeys: [phone], asked: [], wait: undefined });
  copies = new Map([[phone.id, undefined]]);
  server = new FakeServer([host(1), host(2)]);
  // The rules of server/src/web/vault_passkeys.rs.
  server.other = (method, path, body) => {
    const [, id] = /^\/api\/vault\/passkeys(?:\/(.+))?$/.exec(path)!;
    if (method === "DELETE") {
      if (Object.values<unknown[]>(server.services.vault.payload).some((list) => list.length)) return json({ error: "the vault is not empty" }, 409);
      for (const id of copies.keys()) copies.set(id, undefined);
      return new Response(null, { status: 204 });
    }
    if (!id) return json({ passkeys: [...copies].map(([credential_id, copy]) => ({ credential_id, sealed_secret: copy?.sealed_secret ?? null })) });
    if (copies.get(id)) return json({ error: "taken" }, 409);
    copies.set(id, body);
    return new Response(null, { status: 204 });
  };
});
afterEach(signOut);

const read = async (id: string) => new TextDecoder().decode(await vault.readPassword(vault.vaultPassword(id)!));
const stored = () => server.services.vault.payload.passwords as any[];
const secretText = () => new TextDecoder().decode(secrets[0]);
/** What is inside the encryption, as another program would see it. */
const inside = async (entry: any, secret = secretText()) => new TextDecoder().decode(await decrypt(entry.encryption, utf8(secret)));

it("are encrypted like keys, and only the name and the dates can be read", async () => {
  await signIn(phone);
  const id = await vault.addPassword(" nas admin ", " hünter2 ");
  const [entry, ...more] = stored();
  expect(more).toEqual([]);
  expect(entry).toEqual({ id, name: "nas admin", created_at: entry.created_at, updated_at: entry.created_at, encryption: entry.encryption });
  expect(await read(id)).toBe(" hünter2 ");
  // The next one is as long, whatever its password is, so the length says nothing.
  await vault.addPassword("db", "x".repeat(120));
  expect(stored()[1].encryption.ciphertext_base64).toHaveLength(entry.encryption.ciphertext_base64.length);
  expect(JSON.stringify(server.requests)).not.toMatch(/hünter2|hunter|xxxx/);
  expect(JSON.parse(await inside(entry))).toEqual({ id, name: "nas admin", password: " hünter2 " });
  expect(server.services.vault.payload.keys).toEqual([]);
});

it("need a name of their own and something that a terminal can take", async () => {
  await signIn(phone);
  await vault.addPassword("nas", "one");
  await expect(vault.addPassword("  ", "two")).rejects.toThrow("Enter a name.");
  await expect(vault.addPassword("nas ", "two")).rejects.toThrow("already has a password called nas");
  for (const [password, why] of [["", "Enter the password."], ["a\nb", "control character"], ["a\tb", "control character"], ["\x03", "control character"], ["x".repeat(1025), "too long"], ["é".repeat(513), "too long"]] as const) {
    await expect(vault.addPassword("other", password)).rejects.toThrow(why);
    await expect(vault.changePassword(stored()[0].id, { password })).rejects.toThrow(why);
  }
  expect(stored()).toHaveLength(1);
  await vault.addPassword("long", "x".repeat(1024));
  expect(await read(stored()[1].id)).toHaveLength(1024);
});

it("can be changed, renamed and deleted", async () => {
  server.services.hosts.payload.hosts[1].auth = { type: "password", vault_password_id: "later" };
  await signIn(phone);
  const id = await vault.addPassword("nas", "one"), other = await vault.addPassword("db", "two");
  const before = structuredClone(stored());
  await vault.changePassword(id, { password: "three" });
  await vault.changePassword(id, { name: "nas admin" });
  await expect(vault.changePassword(id, { name: "db" })).rejects.toThrow("already has a password called db");
  expect(stored()[0]).toMatchObject({ id, name: "nas admin", created_at: before[0].created_at });
  expect(stored()[1]).toEqual(before[1]);
  expect(await read(id)).toBe("three");
  // The same name again changes nothing.
  const saves = server.saves.length;
  await vault.changePassword(id, { name: "nas admin" });
  expect(server.saves).toHaveLength(saves);
  server.change("hosts", (draft) => { draft.hosts[1].auth.vault_password_id = id; });
  await until(() => vault.hostsUsingPassword(id).length === 1);
  expect(vault.hostsUsingPassword(id).map((item) => item.name)).toEqual(["host-2"]);
  await vault.deletePassword(id);
  expect(stored().map((entry) => entry.id)).toEqual([other]);
  await expect(vault.readPassword({ id, name: "nas admin" })).rejects.toThrow("nas admin is no longer in the vault");
  await expect(vault.changePassword(id, { password: "x" })).rejects.toThrow("no longer in the vault");
  // Its host asks the owner to type, as a host that never had one.
  expect(sync.services.hosts.payload.hosts[1]!.auth).toEqual({ type: "password", vault_password_id: id });
});

it("can't be passed off as another one", async () => {
  await signIn(phone);
  const nas = await vault.addPassword("nas", "for the nas"), bank = await vault.addPassword("bank", "for the bank");
  // Somebody with a stolen login can write to the list. The owner sees "nas" and is about to type it somewhere.
  server.change("vault", ({ passwords: [first, second] }) => { [first.encryption, second.encryption] = [second.encryption, first.encryption]; });
  await until(() => vault.vaultPassword(nas)!.encryption.nonce_base64 === stored()[0].encryption.nonce_base64);
  await expect(read(nas)).rejects.toThrow(/not the password that the vault says/);
  server.change("vault", ({ passwords: [first, second] }) => { [first.encryption, second.encryption] = [second.encryption, first.encryption]; [first.name, second.name] = [second.name, first.name]; });
  await until(() => vault.vaultPassword(nas)!.name === "bank");
  await expect(read(nas)).rejects.toThrow(/not the password that the vault says/);
  await vault.findClosed(vault.vaultPasswords().map(vault.proofOf));
  expect(vault.vaultPasswords().map((entry) => vault.isClosed(vault.proofOf(entry)))).toEqual([true, true]);
  // The list changes between the look and the tap.
  server.change("vault", ({ passwords: [first, second] }) => { [first.name, second.name] = ["nas", "bank"]; });
  await until(() => vault.vaultPassword(nas)!.name === "nas");
  expect(await read(bank)).toBe("for the bank");
  await expect(vault.readPassword({ id: bank, name: "nas" })).rejects.toThrow(/not the password that the vault says/);
  // Nor as a key, or the other way round.
  await expect(vault.privateKey(nas)).rejects.toThrow("no longer in the vault");
  server.change("vault", (draft) => { draft.keys.push({ ...structuredClone(locked.key), id: "fake", fingerprint: undefined, encryption: draft.passwords[1].encryption }); });
  await until(() => vault.vaultKeys().length === 1);
  expect(await vault.opensKey(vault.vaultKey("fake")!)).toBe(true); // it says nothing about itself
});

it("are locked after a passkey reset, until they are typed in again", async () => {
  await signIn(phone);
  const id = await vault.addPassword("nas", "one"), gone = await vault.addPassword("db", "two");
  signOut();
  copies = new Map([[laptop.id, undefined]]);
  wallet.passkeys = [laptop];
  await signIn(laptop);
  const locked = () => vault.vaultPasswords().map((entry) => vault.isClosed(vault.proofOf(entry)));
  await vault.findClosed(vault.vaultPasswords().map(vault.proofOf));
  expect(locked()).toEqual([true, true]);
  await expect(read(id)).rejects.toBeInstanceOf(ClosedKey);
  await expect(read(id)).rejects.toThrow(/can't open this password.*Type it in again/);
  await expect(vault.changePassword(id, { name: "other" })).rejects.toThrow(/can't open this password/);
  await vault.changePassword(id, { password: "again" });
  expect(await read(id)).toBe("again");
  expect(vault.vaultPassword(id)!.name).toBe("nas");
  await vault.deletePassword(gone);
  expect(stored()).toHaveLength(1);
  await vault.findClosed(vault.vaultPasswords().map(vault.proofOf));
  expect(locked()).toEqual([false]);
});

it("are never encrypted with a secret that a passkey reset left behind", async () => {
  await signIn(phone);
  const id = await vault.addPassword("nas", "one");
  const secret = "the secret after the reset";
  copies = new Map([[laptop.id, { sealed_secret: await seal(await laptop.key(), utf8(secret)), secret_id: await secretId(utf8(secret)) }]]);
  wallet.passkeys = [laptop];
  // This page slept, so it did not hear about it.
  await vault.addPassword("db", "two");
  expect(JSON.parse(await inside(stored()[1], secret))).toMatchObject({ name: "db", password: "two" });
  await vault.changePassword(id, { password: "three" });
  expect(JSON.parse(await inside(stored()[0], secret))).toMatchObject({ name: "nas", password: "three" });
});

it("go with the vault when a new one starts, and nothing else does", async () => {
  await signIn(phone);
  await vault.addPassword("nas", "one");
  await vault.addVaultKey("work", pem);
  await vault.startNewVault();
  expect(server.services.vault.payload).toEqual({ keys: [], passwords: [] });
  expect(vault.vaultAccess()).toBe("unlocked");

  // Another browser adds one at that moment.
  const late = { id: "late", name: "late", encryption: locked.key.encryption };
  await vault.addPassword("nas", "two");
  let added = false;
  server.before = (method, path) => { if (method === "PUT" && path === "/api/sync/v2" && !added) { added = true; server.change("vault", (draft) => { draft.passwords.push(late); }); } return undefined; };
  await expect(vault.startNewVault()).rejects.toThrow(/not empty/);
  expect(stored().map((entry) => entry.id)).toEqual(["late"]);
});

it("survive a page of the version before, which does not know them", async () => {
  await signIn(phone);
  const id = await vault.addPassword("nas", "one");
  const before = structuredClone(stored());
  // What version 0.7.0 does: it adds, renames and removes keys in what the server sent.
  await vault.addVaultKey("work", pem);
  await edit("vault", ({ keys }) => { keys[0]!.name = "office"; });
  await edit("vault", (draft) => { draft.keys = draft.keys.filter(() => false); });
  expect(stored()).toEqual(before);
  // Its new vault stops at the server, so the secret of the passwords stays.
  const copy = copies.get(phone.id);
  await expect(vault.renewVault()).rejects.toThrow(/not empty/);
  expect(copies.get(phone.id)).toBe(copy);
  expect(await read(id)).toBe("one");
});

it("keep what a newer version added, inside and outside of the encryption", async () => {
  await signIn(phone);
  const id = await vault.addPassword("nas", "one");
  const newer = JSON.stringify({ ...JSON.parse(await inside(stored()[0])), username: "admin" });
  const encryption = await encrypt(utf8(newer), secrets[0] as never);
  server.change("vault", (draft) => { Object.assign(draft.passwords[0], { encryption, url: "https://nas" }); draft.notes = [{ id: "n" }]; });
  await until(() => (vault.vaultPassword(id) as any).url !== undefined);
  await vault.changePassword(id, { name: "nas admin" });
  await vault.changePassword(id, { password: "two" });
  expect(stored()[0]).toMatchObject({ id, name: "nas admin", url: "https://nas" });
  expect(JSON.parse(await inside(stored()[0]))).toEqual({ id, name: "nas admin", password: "two", username: "admin" });
  expect(server.services.vault.payload.notes).toEqual([{ id: "n" }]);
});

it("don't mix two changes that are made at the same time", async () => {
  await signIn(phone);
  const id = await vault.addPassword("nas", "one");
  let changed = false;
  server.before = (method, path) => {
    if (method !== "PUT" || path !== "/api/sync/v2" || changed) return undefined;
    changed = true;
    server.change("vault", (draft) => { Object.assign(draft.passwords[0], { name: "theirs", encryption: locked.key.encryption }); });
    return undefined;
  };
  await expect(vault.changePassword(id, { name: "ours" })).rejects.toThrow(/changed in another browser/);
  expect(stored()[0]).toMatchObject({ name: "theirs", encryption: locked.key.encryption });
});

it("are saved once when the answer of the server gets lost", async () => {
  await signIn(phone);
  const id = await vault.addPassword("nas", "one");
  let lost = false;
  server.after = (method) => { if (method === "PUT" && !lost) { lost = true; throw new TypeError("network error"); } return undefined; };
  await vault.changePassword(id, { password: "two" });
  expect(lost).toBe(true);
  expect(await read(id)).toBe("two");
});

it("do no harm when the list is damaged", async () => {
  server.services.vault.payload = { keys: [], passwords: "damaged" };
  await signIn(phone);
  expect(vault.vaultPasswords()).toEqual([]);
  await expect(vault.addPassword("nas", "one")).rejects.toThrow();
  server.change("vault", (draft) => { draft.passwords = [{ id: "a", name: "a" }, { id: "b", name: "b", encryption: { ...locked.key.encryption, cipher: "XOR" } }]; });
  await until(() => vault.vaultPasswords().length === 2);
  await expect(read("a")).rejects.toThrow("This password is damaged. Type it in again.");
  await expect(read("b")).rejects.toThrow("This password was encrypted in a way this version does not support. Update Portal.");
  await vault.changePassword("a", { password: "new" });
  expect(await read("a")).toBe("new");
});

it("wait for the passkey when the vault is locked, and are wiped with it", async () => {
  await signIn(phone);
  const id = await vault.addPassword("nas", "one");
  signOut();
  expect(wiped()).toBe(true);
  await begin();
  expect(vault.vaultAccess()).toBe("locked");
  expect(await read(id)).toBe("one");
  expect(wallet.asked).toHaveLength(1);
});

describe("the password that fits", () => {
  const machine = { username: "john", hostname: "NAS.home", port: 22 }, other = { ...machine, hostname: "web-1" };
  const password = { kind: "password", elsewhere: false } as const, passphrase = { kind: "passphrase", elsewhere: false } as const;
  const entry = (id: string) => ({ id, name: id, created_at: "", updated_at: "", encryption: locked.key.encryption });
  const fits = (asked: { kind: "password" | "passphrase"; elsewhere: boolean }, at = machine, of?: Host) => vault.fittingPassword(asked, at, of)?.id;
  const have = async (...ids: string[]) => { server.change("vault", (draft) => { draft.passwords = ids.map(entry); }); await until(() => vault.vaultPasswords().length === ids.length); };
  const naming = (id: string, at: Partial<Host> = { hostname: "nas.home" }) => host(1, { username: "john", port: 22, ...at, auth: { type: "password", vault_password_id: id } });
  beforeEach(async () => { localStorage.clear(); await signIn(phone); });

  it("is the one that the host names", async () => {
    await have("a", "b", "c");
    expect(fits(password, machine, naming("b"))).toBe("b");
    vault.noteUse(password, machine, "c");
    expect(fits(password, machine, naming("b"))).toBe("b");
    // It was deleted, or it is a host with a key.
    expect(fits(password, other, naming("gone"))).toBeUndefined();
    expect(fits(password, other, host(1, { auth: { type: "public_key", vault_key_id: "b" } }))).toBeUndefined();
    // A passphrase is of a key or a disk.
    expect(fits(passphrase, machine, naming("b"))).toBeUndefined();
  });

  it("is not that of a host that moved, on the machine where it was before", async () => {
    await have("a", "b");
    for (const at of [{ hostname: "new.home" }, { hostname: "nas.home", port: 2222 }, { hostname: "nas.home", username: "root" }]) expect(fits(password, machine, naming("b", at))).toBeUndefined();
  });

  it("is the one that was typed on this machine before", async () => {
    await have("a", "b", "c");
    expect(fits(password)).toBeUndefined();
    vault.noteUse(password, machine, "c");
    vault.noteUse(password, machine, "b");
    expect(fits(password, { ...machine, hostname: "nas.HOME" })).toBe("b");
    expect(vault.passwordChoices(password, machine).map(({ id }) => id)).toEqual(["b", "c", "a"]);
    for (const at of [other, { ...machine, port: 2222 }, { ...machine, username: "root" }]) expect(fits(password, at)).toBeUndefined();
    expect(fits(passphrase)).toBeUndefined();
    vault.noteUse(passphrase, machine, "a");
    expect(fits(passphrase)).toBe("a");
    expect(fits(password)).toBe("b");
    await have("a", "c");
    expect(fits(password)).toBeUndefined();
  });

  it("is the only one there is, unless that belongs somewhere else", async () => {
    await have("a");
    expect(fits(password)).toBe("a");
    expect(fits(passphrase)).toBeUndefined();
    vault.noteUse(password, machine, "a");
    expect(fits(password)).toBe("a");
    expect(fits(password, other)).toBeUndefined();
    localStorage.clear();
    server.change("hosts", (draft) => { draft.hosts = [naming("a")]; });
    await until(() => vault.hostsUsingPassword("a").length === 1);
    expect(fits(password, other)).toBeUndefined();
    expect(fits(password, machine, naming("a"))).toBe("a");
  });

  it("is none when the question is about another machine", async () => {
    await have("a");
    vault.noteUse(password, machine, "a");
    for (const kind of ["password", "passphrase"] as const) expect(fits({ kind, elsewhere: true }, machine, naming("a"))).toBeUndefined();
    expect(vault.passwordChoices({ ...password, elsewhere: true }, machine)).toHaveLength(1);
  });

  it("does not depend on what is stored", async () => {
    await have("a", "b");
    for (const stored of ["null", "[]", "7", '{"password john@nas.home":"a"}', '{"password john@nas.home":[null,"b"]}', "{"]) {
      localStorage.setItem("portal.passwords", stored);
      expect(fits(password)).toBeUndefined();
      expect(vault.passwordChoices(password, machine)).toHaveLength(2);
      vault.noteUse(password, machine, "b");
      expect(fits(password)).toBe("b");
    }
    // Only IDs, and only a few.
    for (const id of ["a", "b", "c", "d", "e", "f"]) vault.noteUse(password, machine, id);
    expect(JSON.parse(localStorage.getItem("portal.passwords")!)).toEqual({ "password john@nas.home": ["f", "e", "d", "c", "b"] });
  });
});
