import { api } from "../api/http";
import type { Host, VaultEnrollment, VaultKey } from "../api/types";
import { plain } from "../data/patch";
import { edit, sync } from "../data/sync";
import { now } from "../lib/util";
import { utf8 } from "./bytes";
import { encryptInWorker } from "./client";
import { cleanPrivateKey, keyDetails, type KeyDetails } from "./openssh";
import { entriesOf, vaultKey, vaultKeys } from "./entries";
import { ENROLLMENTS, refreshVaultDevices, replaceDevice } from "./devices";
import { opensKey } from "./closed";
import { confirmVault, currentSecret, renewVault } from "./vault";
import { wrapSecret } from "./wrap";

// What the vault page and its dialogs change: keys and the access of other devices.
// Apart from vault.ts, because the first load does not need it.

/** `reviewed` is the request as the owner saw it: only the key behind the code on the screen gets the secret. */
export async function approveDevice(reviewed: Pick<VaultEnrollment, "id" | "public_key_der_base64">): Promise<void> {
  await confirmVault();
  // Read again: the list can be old, and only a waiting request may get the secret.
  const { id } = reviewed;
  const enrollment = await api<VaultEnrollment>("GET", `${ENROLLMENTS}/${id}`);
  replaceDevice(enrollment);
  if (enrollment.public_key_der_base64 !== reviewed.public_key_der_base64) throw new Error("The code of this request changed while you looked at it. Someone may have tampered with it: refuse it, and ask again on that device.");
  if (enrollment.status !== "pending") throw new Error(`This request is already ${enrollment.status}.`);
  if (enrollment.public_key_algorithm !== "RSA-OAEP-SHA256") throw new Error("This device asks for access in a way this version does not support.");
  const encrypted = await wrapSecret(reviewed.public_key_der_base64, currentSecret());
  replaceDevice(await api<VaultEnrollment>("POST", `${ENROLLMENTS}/${id}/approve`, { encrypted_secret_base64: encrypted }));
}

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

/** Encrypt a private key and add it to the vault. The errors say what is wrong with the key. */
export async function addVaultKey(name: string, privateKey: string): Promise<void> {
  const title = name.trim();
  if (!title) throw new Error(NO_NAME);
  const { text, found } = await details(privateKey);
  await confirmVault();
  const twin = withPrint(found?.fingerprint);
  if (twin && await opensKey(twin)) throw new Error(`This key is already in the vault as ${twin.name}.`);
  if (twin) return reopenVaultKey(twin, privateKey);
  const key = await encrypted(title, text, found);
  await edit("vault", ({ keys }) => addTo(keys, key));
}

/**
 * Make a key usable here that this vault secret does not open, from its key file.
 * What the other client wrote stays as it is, so that client can go on using it.
 */
export async function reopenVaultKey(key: VaultKey, privateKey: string): Promise<void> {
  const { text, found } = await details(privateKey);
  if (!found) throw new Error("This key file has an older format, so Portal can't see whether it is the right key. Convert the file with ssh-keygen -p -f and its name, and try again.");
  if (key.fingerprint && found.fingerprint !== key.fingerprint) throw new Error(`This is another key. ${key.name} is ${key.fingerprint}.`);
  await confirmVault();
  const there = withPrint(found.fingerprint);
  if (there && there.id !== vaultKey(key.id)?.id) throw new Error(`This is the file of ${there.name}, which is in the vault too. Choose the file of ${key.name}. When they are the same key, let your hosts use ${there.name} and delete ${key.name}.`);
  // Another browser can have done it already.
  const entry = there && await opensKey(there) ? undefined : await encrypted(`${key.name} (browser)`, text, found);
  await edit("vault", ({ keys }) => {
    // The desktop leaves the fingerprint out for a key with a passphrase. It is what makes the entries one key.
    const first = keys.find((item) => item.id === key.id);
    if (first && !first.fingerprint) Object.assign(first, found, { updated_at: now() });
    if (entry) addTo(keys, entry);
  });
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

const idsOf = (id: string) => new Set<string | null | undefined>(entriesOf(id).map((entry) => entry.id));

/**
 * Remove what is in the vault, for every device, and start with a new secret.
 * Only what is there now: what another device adds meanwhile stays, and stops it.
 */
export async function startNewVault(): Promise<void> {
  const { keys, secrets = [] } = plain(sync.services.vault.payload) as { keys: VaultKey[]; secrets?: { id?: string }[] };
  const gone = new Set([...keys, ...secrets].map((entry) => entry.id));
  await edit("vault", (draft) => {
    draft.keys = draft.keys.filter((key) => !gone.has(key.id));
    if (draft.secrets) draft.secrets = draft.secrets.filter((entry) => !gone.has((entry as { id?: string }).id));
  });
  await renewVault();
  await refreshVaultDevices().catch(() => {});
}

/** Hosts that use the key keep their setting; see `hostsUsingKey`. */
export async function deleteVaultKey(id: string): Promise<void> {
  const ids = idsOf(id);
  await edit("vault", (draft) => { draft.keys = draft.keys.filter((key) => !ids.has(key.id)); });
}

export function hostsUsingKey(id: string): Host[] {
  const ids = idsOf(id);
  return sync.services.hosts.payload.hosts.filter((host) => host.auth.type === "public_key" && ids.has(host.auth.vault_key_id));
}
