import type { Host, VaultKey } from "../api/types";
import { plain } from "../data/patch";
import { edit, sync } from "../data/sync";
import { now } from "../lib/util";
import { utf8 } from "./bytes";
import { encryptInWorker } from "./encrypt";
import { cleanPrivateKey, keyDetails, type KeyDetails } from "./openssh";
import { vaultKey, vaultKeys } from "./entries";
import { opensKey } from "./closed";
import { vaultPasswords } from "./passwords";
import { confirmVault, currentSecret, renewVault } from "./vault";

// What the vault page and its dialogs change.
// Apart from vault.ts, because the first load does not need it.

const NO_NAME = "Enter a name.";
const details = async (privateKey: string) => {
  const text = cleanPrivateKey(privateKey);
  return { text, found: await keyDetails(text) };
};

async function encrypted(name: string, text: string, found: KeyDetails | undefined): Promise<VaultKey> {
  const encryption = await encryptInWorker(utf8(text), currentSecret);
  const at = now();
  return plain({ id: crypto.randomUUID(), name, ...found, created_at: at, updated_at: at, encryption });
}
const addTo = (keys: VaultKey[], key: VaultKey) => { if (!keys.some((item) => item.id === key.id)) keys.push(plain(key)); };
const withPrint = (print: string | undefined) => (print ? vaultKeys().find((key) => key.fingerprint === print) : undefined);

/** Encrypt a private key and add it to the vault. Resolves with its ID. The errors say what is wrong with the key. */
export async function addVaultKey(name: string, privateKey: string): Promise<string> {
  const title = name.trim();
  if (!title) throw new Error(NO_NAME);
  const { text, found } = await details(privateKey);
  await confirmVault();
  const twin = withPrint(found?.fingerprint);
  if (twin && await opensKey(twin)) throw new Error(`This key is already in the vault as ${twin.name}.`);
  if (twin) { await reopenVaultKey(twin, privateKey); return twin.id; }
  const key = await encrypted(title, text, found);
  await edit("vault", ({ keys }) => addTo(keys, key));
  return key.id;
}

/** Encrypt a key again that this vault secret does not open, from its key file. Hosts go on using it. */
export async function reopenVaultKey(key: VaultKey, privateKey: string): Promise<void> {
  const { text, found } = await details(privateKey);
  if (!found) throw new Error("This key file has an older format, so Portal can't see whether it is the right key. Convert the file with ssh-keygen -p -f and its name, and try again.");
  if (key.fingerprint && found.fingerprint !== key.fingerprint) throw new Error(`This is another key. ${key.name} is ${key.fingerprint}.`);
  await confirmVault();
  const there = withPrint(found.fingerprint);
  if (there && there.id !== key.id) throw new Error(`This is the file of ${there.name}, which is in the vault too. Choose the file of ${key.name}. When they are the same key, let your hosts use ${there.name} and delete ${key.name}.`);
  // Another browser can have done it already.
  const current = vaultKey(key.id);
  if (current && await opensKey(current)) return;
  const { encryption } = await encrypted(key.name, text, found);
  const at = now();
  await edit("vault", ({ keys }) => {
    const entry = keys.find((item) => item.id === key.id);
    if (!entry) throw new Error(`${key.name} is no longer in the vault.`);
    Object.assign(entry, found, { encryption: plain(encryption), updated_at: at });
  });
}

/** Goes with every copy of a private key. */
export const KEEP_SAFE = "Whoever has the file can sign in to your hosts, without your passkey, so keep it in a safe place.";
export const FIRST_600 = "On a computer, run chmod 600 on this file first, or ssh refuses it.";

/** Let the browser save a private key as the file it came from, or would have come from. */
export function saveKeyFile(name: string, privateKey: string): void {
  const url = URL.createObjectURL(new Blob([privateKey], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name.replace(/[^\p{L}\p{N}@._-]+/gu, "-").replace(/^[-.]+|[-.]+$/g, "") || "portal-key";
  link.click();
  // The browser has started to read it by then. Until this the key stays in memory.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function renameVaultKey(id: string, name: string): Promise<void> {
  const title = name.trim();
  if (!title) throw new Error(NO_NAME);
  const at = now();
  await edit("vault", ({ keys }) => {
    const key = keys.find((item) => item.id === id);
    if (key && key.name !== title) Object.assign(key, { name: title, updated_at: at });
  });
}

/**
 * Remove what is in the vault, for every device, and start with a new secret.
 * Only what is there now: what another device adds meanwhile stays, and stops it.
 */
export async function startNewVault(): Promise<void> {
  const gone = new Set([...vaultKeys(), ...vaultPasswords()].map((entry) => entry.id));
  await edit("vault", (draft) => {
    draft.keys = draft.keys.filter((key) => !gone.has(key.id));
    if (Array.isArray(draft.passwords)) draft.passwords = draft.passwords.filter((entry) => !gone.has(entry.id));
  });
  await renewVault();
}

/** Hosts that use the key keep their setting; see `hostsUsingKey`. */
export async function deleteVaultKey(id: string): Promise<void> {
  await edit("vault", (draft) => { draft.keys = draft.keys.filter((key) => key.id !== id); });
}

export function hostsUsingKey(id: string): Host[] {
  return sync.services.hosts.payload.hosts.filter((host) => host.auth.type === "public_key" && host.auth.vault_key_id === id);
}
