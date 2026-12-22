import { createEffect, createRoot, createSignal } from "solid-js";
import { ApiError, api, request } from "../api/http";
import { session, takePasskeyKey } from "../api/session";
import { plain } from "../data/patch";
import { errorText } from "../lib/util";
import type { Bytes } from "./bytes";
import type { Proof } from "./cipher";
import { ClosedKey, decryptInWorker, stopWorker } from "./client";
import { entriesOf } from "./entries";
import { askPasskey, CANNOT_OPEN, newSecret, seal, secretId, unseal, type PasskeyKey } from "./passkey";
import { clearKeys, loadKey, saveKey } from "./store";

// One random secret encrypts everything this client puts in the vault. The server has
// it sealed for each of the owner's passkeys, so signing in opens the vault. The
// first sign-in makes the secret. It is only ever in memory, as bytes, and is wiped
// at sign-out.

/** locked: the passkey has to be asked, which only happens when a key is needed. */
export type VaultAccess = "loading" | "locked" | "unlocked";

const [access, setAccess] = createSignal<VaultAccess>("loading");
const [problem, setProblem] = createSignal<string>();
export const vaultAccess = access;
/** Why the vault did not open by itself. */
export const vaultProblem = problem;
const [unready, setUnready] = createSignal(0);
/** How many of the owner's other passkeys do not open the vault yet. */
export const unreadyPasskeys = unready;
/** The passkey can only sign in, so a new vault would not open either. */
export const passkeyCannotOpen = (): boolean => problem() === CANNOT_OPEN;

/** Resolves once the first try is done. A slow or missing answer does not hold anything up for long. */
export const vaultSettled = (): Promise<void> => new Promise((resolve) => createRoot((dispose) => {
  const done = () => { clearTimeout(limit); dispose(); resolve(); };
  const limit = setTimeout(done, 3000);
  createEffect(() => { if (access() !== "loading") queueMicrotask(done); });
}));

interface Sealed { credential_id: string; sealed_secret: string | null }
const PASSKEYS = "/api/vault/passkeys";
const listPasskeys = async (): Promise<Sealed[]> => (await api<{ passkeys: Sealed[] }>("GET", PASSKEYS)).passkeys;

let generation = 0;
let user = "";
let secret: Bytes | undefined;
/** The sealed secret that it came from. */
let copy: string | undefined;
/** Of the passkey that signed in here. */
let own: PasskeyKey | undefined;
let first: Promise<void> = Promise.resolve();
let asking: Promise<void> | undefined;
let channel: BroadcastChannel | undefined;

/** Not for use outside this folder. */
export const currentSecret = (): Bytes => {
  if (!secret) throw new Error("The vault is locked.");
  return secret;
};

const GONE = "You signed out while the vault was opening.";
const BROKEN = "Your passkey no longer fits your vault. This happens when a password manager replaced it. Sign in with another passkey, or start a new vault and add your key files again.";
const OTHER = "This passkey is new and can't open your vault yet. Unlock it once with the passkey you used before.";

export function startVault(): () => void {
  const mine = ++generation;
  const now = session();
  user = now.state === "signed-in" ? now.user.id : "";
  setAccess("loading");
  setProblem(undefined);
  const begin = () => { first = resume(mine); };
  begin();
  // Another tab asked for the passkey, so this one need not.
  if (typeof BroadcastChannel === "function") {
    channel = new BroadcastChannel("portal-vault");
    channel.onmessage = () => {
      if (asking) return;
      if (secret) recheck(mine).catch(() => {});
      else begin();
    };
  }
  return () => {
    generation++;
    channel?.close();
    channel = undefined;
    clearKeys().catch(() => {});
    secret?.fill(0);
    secret = own = undefined;
    user = "";
    stopWorker();
    setProblem(undefined);
    setAccess("loading");
  };
}

/** Open the vault without a question, when that is possible. */
async function resume(mine: number): Promise<void> {
  try {
    const fresh = takePasskeyKey();
    if (fresh) await keep(fresh);
    else own = await loadKey(user).catch(() => undefined);
    if (mine !== generation) return;
    if (own && await openWith(own, mine)) return;
    if (mine === generation && (own || fresh === null)) setProblem(own ? OTHER : CANNOT_OPEN);
  } catch (error) {
    if (mine === generation) setProblem(errorText(error));
  }
  if (mine === generation && !secret) setAccess("locked");
}

/** Private windows cannot keep it. Then a reload asks for the passkey again. */
async function keep(key: PasskeyKey): Promise<void> {
  own = key;
  await saveKey({ ...key, user }).catch(() => {});
  channel?.postMessage("changed");
}

/** False when another passkey has to open the vault first. */
async function openWith(key: PasskeyKey, mine: number): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    const passkeys = await listPasskeys();
    const known = passkeys.find((item) => item.credential_id === key.credential);
    if (!known) {
      // It went with a passkey reset. What is stored of it is of no use any more.
      if (own === key) { own = undefined; await clearKeys().catch(() => {}); }
      return false;
    }
    let sealed = known.sealed_secret;
    let opened: Bytes;
    if (sealed) {
      try { opened = await unseal(key, sealed); } catch { throw new Error(BROKEN); }
    } else if (passkeys.some((item) => item.sealed_secret)) {
      return false;
    } else {
      opened = newSecret();
      try {
        sealed = await give(key, opened);
      } catch (error) {
        opened.fill(0);
        // Another browser made the first secret a moment earlier. Use that one.
        if (error instanceof ApiError && error.status === 409 && !attempt) continue;
        throw error;
      }
    }
    if (mine !== generation) { opened.fill(0); throw new Error(GONE); }
    secret?.fill(0);
    secret = opened;
    copy = sealed;
    setUnready(passkeys.filter((item) => !item.sealed_secret && item !== known).length);
    setProblem(undefined);
    setAccess("unlocked");
    return true;
  }
}

/** The server keeps the first copy for each passkey, and copies of one secret only. */
const give = async (key: PasskeyKey, value: Bytes): Promise<string> => {
  const sealed = await seal(key, value);
  await request("PUT", `${PASSKEYS}/${key.credential}`, { sealed_secret: sealed, secret_id: await secretId(value) });
  return sealed;
};

/** A passkey reset in another browser leaves a secret here that nobody can open again. */
async function recheck(mine: number): Promise<void> {
  const before = secret;
  if (!before) return;
  const passkeys = await listPasskeys();
  if (mine !== generation || secret !== before) return;
  if (passkeys.some((item) => item.sealed_secret === copy)) return void setUnready(passkeys.filter((item) => !item.sealed_secret).length);
  before.fill(0);
  secret = own = undefined;
  setAccess("loading");
  await (first = resume(mine));
}

/** Notice what other browsers changed. Does nothing while the vault is not open. */
export const checkVault = (): Promise<void> => recheck(generation);

/** Like `unlockVault`, for when something will be encrypted: it must be with the secret that the passkey opens now. */
export async function confirmVault(): Promise<void> {
  await recheck(generation);
  await unlockVault();
}

/** Asks for the passkey when the vault is not open yet. Call it when the owner does something that needs a key. */
export function unlockVault(): Promise<void> {
  if (secret) return Promise.resolve();
  const mine = generation;
  return asking ??= unlock(mine).catch((error) => {
    if (mine === generation && errorText(error) === CANNOT_OPEN) setProblem(CANNOT_OPEN);
    throw error;
  }).finally(() => { asking = undefined; });
}

/** Forget the secret of the vault, which has to be empty, and make a new one. Asks for the passkey only when its key is not here. */
export async function renewVault(): Promise<void> {
  const mine = generation;
  await request("DELETE", PASSKEYS);
  if (mine !== generation) return;
  secret?.fill(0);
  secret = undefined;
  setProblem((now) => (now === CANNOT_OPEN ? now : undefined));
  setAccess("locked");
  channel?.postMessage("changed");
  if (own) await openWith(own, mine);
}

async function unlock(mine: number): Promise<void> {
  await first;
  if (mine !== generation) throw new Error(GONE);
  if (secret) return;
  // The server may have been away at the start. Another passkey can still fit when this one does not.
  if (own && await openWith(own, mine).catch((error) => { if (error instanceof ApiError || mine !== generation) throw error; return false; })) return;
  const passkeys = await listPasskeys();
  const able = passkeys.filter((item) => item.sealed_secret);
  const asked = await askPasskey((able.length ? able : passkeys).map((item) => item.credential_id));
  if (mine !== generation) throw new Error(GONE);
  if (!await openWith(asked, mine)) throw new Error(OTHER);
  // From now on the passkey that signed in here is enough, unless it no longer fits.
  if (own && own.credential !== asked.credential) await give(own, currentSecret()).then(() => setUnready((count) => count - 1), () => keep(asked));
  else await keep(asked);
}

/** Decrypt one private key. A `ClosedKey` error means that no entry of it was encrypted with this secret. */
export async function privateKey(id: string): Promise<string> {
  await unlockVault();
  let failure: unknown;
  for (const { encryption, fingerprint } of entriesOf(id)) {
    try {
      return await read(plain({ encryption, fingerprint }));
    } catch (error) {
      if (!failure || error instanceof ClosedKey) failure = error;
    }
  }
  throw failure ?? new Error("This key is no longer in the vault.");
}

async function read(entry: Proof): Promise<string> {
  const bytes = await decryptInWorker(entry, currentSecret);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("This key is damaged. Delete it and add it again.");
  } finally {
    bytes.fill(0);
  }
}
