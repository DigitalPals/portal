import { createEffect, createRoot, createSignal, on } from "solid-js";
import { readEvents } from "../api/events";
import { ApiError, api } from "../api/http";
import { session } from "../api/session";
import type { VaultEnrollment } from "../api/types";
import { plain } from "../data/patch";
import { sync } from "../data/sync";
import { utf8, type Bytes } from "./bytes";
import { decryptInWorker, stopWorker } from "./client";
import { loadDevice, removeDevice, saveDevice, type Device } from "./store";

// The vault secret lives in the keychain of Portal desktop. This browser makes a
// key pair and asks for access; an unlocked device then encrypts the secret for
// that key pair and the Hub passes it on. The secret is only ever in memory, as
// bytes, and is wiped at sign-out. The key pair stays: it opens nothing without
// signing in with the passkey, and dropping it would mean asking for access after
// every sign-out. "Forget" removes it.

/**
 * none: this browser never asked. pending: waiting for approval in Portal.
 * checking: trying the approval on the vault takes a moment. doubt: it opens only
 * a part of the vault, so the owner decides. empty: approved, but without a key in
 * the vault nothing can tell whether the approval is the owner's.
 */
export type VaultAccess = "loading" | "none" | "pending" | "checking" | "doubt" | "empty" | "unlocked" | "revoked" | "unsupported";

const [access, setAccess] = createSignal<VaultAccess>("loading");
const [devices, setDevices] = createSignal<VaultEnrollment[]>([]);
const [problem, setProblem] = createSignal<string>();
const [device, setDevice] = createSignal<Device>();
export const vaultAccess = access;
/** All vault access requests of the owner, newest first. `thisDevice` is this browser's id. */
export const vaultDevices = devices;
export const thisDevice = (): string | undefined => device()?.enrollment;
/** The public key this browser made. Its code is the one to compare; the Hub's copy could have been swapped. */
export const thisDeviceKey = (): string | undefined => device()?.publicKey;
/** How many other devices ask for the vault. Looked up at the start and when the page comes back to the front. */
export const waitingDevices = (): number => devices().filter((item) => item.status === "pending" && item.id !== thisDevice()).length;
/** Why access ended without the owner asking for it. */
export const vaultProblem = problem;

/**
 * Resolves once the first check is done. A slow or missing answer does not hold
 * anything up for long. `shown`: the caller tells about a longer check itself.
 */
export const vaultSettled = (shown = false): Promise<void> => new Promise((resolve) => createRoot((dispose) => {
  const done = () => { clearTimeout(limit); dispose(); resolve(); };
  const limit = setTimeout(done, 3000);
  createEffect(() => { if (access() !== "loading" && (shown || access() !== "checking")) queueMicrotask(done); });
}));

export const ENROLLMENTS = "/api/vault/enrollments";
let generation = 0;
let user = "";
let secret: Bytes | undefined;
/** The device whose approval is being opened. */
let opening: Device | undefined;
/** The approval of this browser, as the Hub told it last. */
let approved: VaultEnrollment | undefined;
let stream: AbortController | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let checked = 0;
let channel: BroadcastChannel | undefined;

/** Not for use outside this folder. */
export const currentSecret = (): Bytes => {
  if (!secret) throw new Error("The vault is locked.");
  return secret;
};

function lock(): void {
  unfollow();
  secret?.fill(0);
  secret = undefined;
  approved = undefined;
  stopWorker();
}

function unfollow(): void {
  stream?.abort();
  stream = undefined;
  clearTimeout(timer);
}

/** Forget the key pair and the secret on this browser only. */
async function drop(next: VaultAccess): Promise<void> {
  lock();
  setDevice(undefined);
  setAccess(next);
  await removeDevice(user).catch(() => {});
}

export function startVault(): () => void {
  const mine = ++generation;
  const state = session();
  user = state.state === "signed-in" ? state.user.id : "";
  setAccess("loading");
  setProblem(undefined);
  void resume(mine);
  const dispose = createRoot((dispose) => {
    // What the approval is worth depends on what is in the vault: see `prove`.
    createEffect(on([() => sync.ready, () => sync.services.vault.revision], () => { if (approved) void settle(approved, mine); }));
    return dispose;
  });
  // Other tabs of this browser share the key pair. While this one catches up it is
  // "loading", so that connecting waits instead of failing.
  if (typeof BroadcastChannel === "function") {
    channel = new BroadcastChannel("portal-vault");
    channel.onmessage = () => { const before = access(); lock(); setDevice(undefined); setAccess("loading"); void resume(mine, before); };
  }
  const wake = () => {
    if (document.visibilityState === "visible" && Date.now() - checked > 60_000) void verify(mine);
  };
  document.addEventListener("visibilitychange", wake);
  return () => {
    generation++;
    document.removeEventListener("visibilitychange", wake);
    channel?.close();
    channel = undefined;
    dispose();
    lock();
    user = "";
    setDevice(undefined);
    setDevices([]);
    setProblem(undefined);
    setAccess("loading");
  };
}

async function resume(mine: number, before?: VaultAccess): Promise<void> {
  let stored: Device | undefined;
  try {
    if (!globalThis.crypto?.subtle || !globalThis.indexedDB || !globalThis.Worker) throw new Error();
    stored = await loadDevice(user);
  } catch {
    if (mine === generation) setAccess("unsupported");
    return;
  }
  if (mine !== generation) return;
  setDevice(stored?.enrollment && stored.publicKey ? stored : undefined);
  if (!thisDevice()) setAccess(before === "revoked" ? "revoked" : "none");
  return verify(mine);
}

/** Ask the Hub what became of this browser's request, and who else asks. */
async function verify(mine: number): Promise<void> {
  if (mine !== generation) return;
  clearTimeout(timer);
  const id = thisDevice();
  try {
    await refreshVaultDevices();
  } catch {
    if (mine === generation && id && id === thisDevice() && !secret) timer = setTimeout(() => void verify(mine), 5000);
  }
}

const TAMPERED = "Your Hub showed another code for this browser than the one made here, so the request was dropped. Someone may have changed it. Ask again, and compare the codes before you approve.";

/** End access that is no good, at the Hub too: nobody should take it for a device that has the vault. */
async function refuse(id: string, reason: string): Promise<void> {
  setProblem(reason);
  await drop("none");
  await revoke(id).catch(() => {});
}

async function settle(enrollment: VaultEnrollment, mine: number): Promise<void> {
  const own = device();
  // An older answer can arrive after the request was dropped or replaced.
  if (!own || own.enrollment !== enrollment.id) return;
  if (enrollment.status === "revoked") return drop("revoked");
  if (enrollment.public_key_der_base64 !== own.publicKey) return refuse(enrollment.id, TAMPERED);
  if (opening === own || (secret && (!sync.ready || sync.services.vault.payload.keys.length))) return;
  const approval = enrollment.encrypted_secret_base64;
  if (enrollment.status === "pending" || !approval) {
    setAccess("pending");
    return follow(enrollment.id, mine);
  }
  unfollow();
  approved = enrollment;
  if (own.proven !== approval && !sync.ready) return;
  opening = own;
  const current = () => mine === generation && own === device();
  const slow = setTimeout(() => { if (current()) setAccess("checking"); }, 500);
  let opened: Bytes | undefined;
  try {
    const { FOREIGN, openStored, prove } = await import("./prove");
    opened = await openStored(own.key, approval).catch(() => undefined);
    const verdict = opened && await prove(opened, approval, () => own.proven === approval);
    if (!current()) return;
    if (!verdict) return await refuse(enrollment.id, "The approval does not fit this browser's key. Ask for access again.");
    if (verdict === "foreign") return await refuse(enrollment.id, FOREIGN);
    secret?.fill(0);
    secret = undefined;
    if (verdict === "unlocked") [secret, opened] = [opened, undefined];
    const proven = secret && approval;
    if (own.proven !== proven) {
      own.proven = proven;
      saveDevice(own).catch(() => {}); // It is only tried again next time.
    }
    setProblem(undefined);
    setAccess(verdict);
  } catch {
    // The files or the worker did not load, or there was no memory. The next check tries again.
    if (!current()) return;
    setProblem("The vault could not start in this browser. Reload the page and try again.");
    setAccess("none");
  } finally {
    clearTimeout(slow);
    opened?.fill(0);
    if (opening === own) opening = undefined;
  }
}

/** Wait for the approval: a live stream, with a slow check in case it is dead or blocked. */
function follow(id: string, mine: number): void {
  clearTimeout(timer);
  timer = setTimeout(() => void verify(mine), 30_000);
  if (stream) return;
  const { signal } = (stream = new AbortController());
  readEvents(`${ENROLLMENTS}/${id}/events`, signal, (type, data) => {
    if (type === "vault_enrollment") void settle((JSON.parse(data) as { enrollment: VaultEnrollment }).enrollment, mine);
  }).catch(() => {}).then(() => {
    if (signal.aborted) return;
    unfollow();
    timer = setTimeout(() => void verify(mine), 5000);
  });
}

/** The Hub takes at most 100 bytes. */
function deviceNameFor(name: string): string {
  let text = name.trim() || "Browser";
  while (utf8(text).length > 100) text = [...text].slice(0, -1).join("");
  return text.trim();
}

/** Create this browser's key pair and ask the owner's other devices for access. */
export async function requestVaultAccess(deviceName: string): Promise<void> {
  const mine = generation;
  const owner = user;
  if (access() === "unsupported") throw new Error(unsupported);
  if (thisDevice()) await forgetVaultAccess();
  setProblem(undefined);
  const { createKey } = await import("./wrap");
  const { publicKey, stored } = await createKey();
  // Stored before asking: a private window that cannot keep the key must not leave a request behind.
  try {
    await saveDevice({ user: owner, key: stored, publicKey });
  } catch {
    if (mine === generation) setAccess("unsupported");
    throw new Error(unsupported);
  }
  let enrollment: VaultEnrollment;
  try {
    enrollment = await api<VaultEnrollment>("POST", ENROLLMENTS, {
      device_name: deviceNameFor(deviceName), public_key_algorithm: "RSA-OAEP-SHA256", public_key_der_base64: publicKey,
    });
    await saveDevice({ user: owner, enrollment: enrollment.id, key: stored, publicKey });
  } catch (error) {
    await removeDevice(owner).catch(() => {});
    throw error;
  }
  if (mine !== generation) return;
  setDevice({ user: owner, enrollment: enrollment.id, key: stored, publicKey });
  channel?.postMessage("changed");
  await settle(enrollment, mine);
}
const unsupported = "This browser cannot keep a vault key. Private windows and connections without HTTPS do not allow it.";

/** The owner uses the vault although only a part of it opens with `approval`. */
export async function acceptVaultAccess(approval: string): Promise<void> {
  const own = device();
  if (!own) return;
  own.proven = approval;
  await saveDevice(own).catch(() => {}); // Then it asks again next time.
  channel?.postMessage("changed");
  if (approved) await settle(approved, generation);
}

/** Drop this browser's key pair and revoke its request. `reason` is shown with the offer to ask again. */
export async function forgetVaultAccess(reason?: string): Promise<void> {
  const id = thisDevice();
  setProblem(reason);
  await drop("none");
  channel?.postMessage("changed");
  if (!id) return;
  try {
    await revoke(id);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return;
    throw new Error("Removed from this browser, but the Hub could not be told. Revoke this browser in the list of devices.");
  }
}

export async function refreshVaultDevices(): Promise<void> {
  const mine = generation, id = thisDevice();
  const { enrollments } = await api<{ enrollments: VaultEnrollment[] }>("GET", `${ENROLLMENTS}?status=all`);
  if (mine !== generation) return;
  checked = Date.now();
  setDevices(enrollments);
  const own = enrollments.find((item) => item.id === thisDevice());
  if (own) await settle(own, mine);
  // The Hub does not know the request any more. A request made since this question left is simply not in the list yet.
  else if (id && id === thisDevice()) await drop("none");
}

export const replaceDevice = (next: VaultEnrollment): void => { setDevices((list) => list.map((item) => (item.id === next.id ? next : item))); };

async function revoke(id: string): Promise<void> {
  replaceDevice(await api<VaultEnrollment>("POST", `${ENROLLMENTS}/${id}/revoke`));
}

/** The device keeps what it already decrypted; it cannot open the vault again. */
export async function revokeDevice(id: string): Promise<void> {
  await revoke(id);
  if (id !== thisDevice()) return;
  await drop("revoked");
  channel?.postMessage("changed");
}

/** Decrypt one private key. Rejects when the vault is not unlocked. */
export async function privateKey(id: string): Promise<string> {
  if (user) await vaultSettled();
  currentSecret();
  const key = sync.services.vault.payload.keys.find((item) => item.id === id);
  if (!key) throw new Error("This key is no longer in the vault.");
  const bytes = await decryptInWorker(plain(key.encryption ?? {}), currentSecret);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("This key is damaged. Delete it and add it again.");
  } finally {
    bytes.fill(0);
  }
}
