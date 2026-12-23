import type { Host, VaultPassword } from "../api/types";
import { plain, same } from "../data/patch";
import { edit, sync } from "../data/sync";
import { byName } from "../lib/text";
import { address, now, readStorage, writeStorage } from "../lib/util";
import { utf8, type Bytes } from "./bytes";
import type { Label, Proof } from "./cipher";
import { decryptInWorker } from "./client";
import { opensKey } from "./closed";
import { sealInWorker } from "./encrypt";
import { confirmVault, currentSecret, unlockVault } from "./vault";

// Passwords in the vault, for hosts and for sudo. The name of a password is also inside what
// is encrypted. So what a page shows as "nas" is what the owner called that, also when
// somebody with a stolen login changed the list. That is why a new name encrypts it again.

/** A newer version, or somebody with a stolen login, can have put anything there. */
export const vaultPasswords = (): VaultPassword[] => { const { passwords } = sync.services.vault.payload; return Array.isArray(passwords) ? passwords : []; };
export const vaultPassword = (id: string | undefined): VaultPassword | undefined => vaultPasswords().find((entry) => entry.id === id);
export const proofOf = ({ id, name, encryption }: VaultPassword): Proof => ({ encryption, label: { id, name } });

/** More than a terminal takes on one line is a mistake, and so is what a terminal takes as a key, such as Ctrl+C. */
const LONGEST = 1024;
export function passwordProblem(password: string): string | undefined {
  if (!password) return "Enter the password.";
  if (/[\x00-\x1f\x7f-\x9f]/.test(password)) return "A terminal can't take this password: it has a tab, a new line or a control character in it.";
  if (utf8(password).length > LONGEST) return `This is too long for a password. Use at most ${LONGEST} characters.`;
  return undefined;
}

function checked(name: string, own?: string): string {
  const title = name.trim();
  if (!title) throw new Error("Enter a name.");
  if (vaultPasswords().some((entry) => entry.name === title && entry.id !== own)) throw new Error(`The vault already has a password called ${title}.`);
  return title;
}
const refuse = (password: string) => { const problem = passwordProblem(password); if (problem) throw new Error(problem); };

/** Resolves with the ID of the new entry. */
export async function addPassword(name: string, password: string): Promise<string> {
  const title = checked(name);
  refuse(password);
  await confirmVault();
  const id = crypto.randomUUID(), at = now();
  const encryption = await sealInWorker({ id, name: title }, utf8(password), undefined, currentSecret);
  await edit("vault", (draft) => {
    const list = draft.passwords ??= [];
    if (!list.some((entry) => entry.id === id)) list.push(plain({ id, name: title, created_at: at, updated_at: at, encryption }));
  });
  return id;
}

/** Give an entry another name, another password or both. A password that the passkey does not open needs a new one. */
export async function changePassword(id: string, { name, password }: { name?: string; password?: string }): Promise<void> {
  const before = vaultPassword(id);
  if (!before) throw new Error("This password is no longer in the vault.");
  const title = name === undefined ? before.name : checked(name, id);
  if (password !== undefined) refuse(password);
  else if (title === before.name) return;
  await confirmVault();
  const old = plain(proofOf(before));
  // What else is in there, from a newer version, stays. Of a locked one nobody knows.
  const opens = password === undefined || await opensKey(old);
  const encryption = await sealInWorker({ id, name: title }, password === undefined ? undefined : utf8(password), opens ? old : undefined, currentSecret);
  const at = now();
  await edit("vault", (draft) => {
    const entry = draft.passwords?.find((item) => item.id === id);
    if (!entry) throw new Error(`${before.name} is no longer in the vault.`);
    // Half of this change and half of another one would fit together badly.
    if (!same(proofOf(entry), old) && !same(entry.encryption, encryption)) throw new Error(`${before.name} was changed in another browser at the same time. Try again.`);
    Object.assign(entry, { name: title, encryption: plain(encryption), updated_at: at });
  });
}

/** Hosts that use it keep their setting, and the owner types the password again. */
export async function deletePassword(id: string): Promise<void> {
  await edit("vault", (draft) => { if (draft.passwords) draft.passwords = draft.passwords.filter((entry) => entry.id !== id); });
}

export const hostsUsingPassword = (id: string): Host[] =>
  sync.services.hosts.payload.hosts.filter((host) => host.auth.type === "password" && host.auth.vault_password_id === id);

// Which passwords this browser typed where, the last one first. Only their IDs. Most hosts sign
// in with a key, so they name no password, and still sudo asks for one every time.
const USED = "portal.passwords";
/** What a terminal asks, and of which machine. */
export interface Asked { kind: "password" | "passphrase"; elsewhere: boolean }
const placeOf = ({ kind }: Asked, { username, hostname, port }: Pick<Host, "username" | "hostname" | "port">) => `${kind} ${address({ username, hostname: hostname.toLowerCase(), port })}`;
const used = (): [place: string, ids: string[]][] => Object.entries(readStorage<Record<string, string[]>>(localStorage, USED, {}) ?? {}).filter(([, ids]) => Array.isArray(ids));
const usedAt = (place: string): string[] => used().find(([name]) => name === place)?.[1] ?? [];

export function noteUse(asked: Asked, machine: Parameters<typeof placeOf>[1], id: string): void {
  const place = placeOf(asked, machine);
  writeStorage(localStorage, USED, Object.fromEntries([...used(), [place, [id, ...usedAt(place).filter((other) => other !== id)].slice(0, 5)]]));
}

/**
 * The password for this question, when there is hardly a doubt: the one that the host names, else the one that
 * was typed on this machine before, else the only one there is. One that belongs to another machine is never it,
 * and neither is any for a question about another machine. Those take a choice, so a tap too many gives nothing away.
 */
export function fittingPassword(asked: Asked, machine: Parameters<typeof placeOf>[1], host: Host | undefined): VaultPassword | undefined {
  if (asked.elsewhere) return undefined;
  const place = placeOf(asked, machine), auth = host?.auth, all = vaultPasswords();
  // The host can have moved since this terminal was opened. Its password is for where it is now.
  const own = auth?.type === "password" && asked.kind === "password" && placeOf(asked, host!) === place ? vaultPassword(auth.vault_password_id) : undefined;
  const [first] = all, belongs = (id: string) => hostsUsingPassword(id).length > 0 || used().some(([name, ids]) => name !== place && ids.includes(id));
  return own ?? vaultPassword(usedAt(place)[0]) ?? (asked.kind === "password" && first && all.length === 1 && !belongs(first.id) ? first : undefined);
}

/** All of them, those that were typed on this machine before in front. */
export function passwordChoices(asked: Asked, machine: Parameters<typeof placeOf>[1]): VaultPassword[] {
  const ids = usedAt(placeOf(asked, machine)), rank = ({ id }: VaultPassword) => (ids.includes(id) ? ids.indexOf(id) : ids.length);
  return vaultPasswords().toSorted((a, b) => rank(a) - rank(b) || byName(a, b));
}

/**
 * The password as bytes. Wipe them after use. `shown` is what the owner saw when they asked for it, and
 * they get that one or an error. A `ClosedKey` error means that it was encrypted with another secret.
 */
export async function readPassword(shown: Label): Promise<Bytes> {
  await unlockVault();
  const entry = vaultPassword(shown.id);
  if (!entry) throw new Error(`${shown.name} is no longer in the vault.`);
  return decryptInWorker(plain({ encryption: entry.encryption, label: { id: shown.id, name: shown.name } }), currentSecret);
}
