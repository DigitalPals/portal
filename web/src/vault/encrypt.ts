import type { VaultEncryption } from "../api/types";
import type { Bytes } from "./bytes";
import type { Label, Proof } from "./cipher";
import { queued } from "./client";
import type { KeyDetails } from "./openssh";

// What the vault worker does when the owner changes the vault. `plaintext` moves to the worker,
// so it is empty here afterwards.

export const encryptInWorker = async (plaintext: Bytes, secret: () => Bytes): Promise<VaultEncryption> =>
  (await queued(() => ({ encrypt: "key", plaintext, secret: secret().slice() }))).encryption!;
/** Encrypt a password under its label. Without `plaintext` it stays what it is in `before`. */
export const sealInWorker = async (label: Label, plaintext: Bytes | undefined, before: Proof | undefined, secret: () => Bytes): Promise<VaultEncryption> =>
  (await queued(() => ({ encrypt: "password", label, plaintext, before, secret: secret().slice() }))).encryption!;
/** The public half of a key, read from the private key. */
export const publicPartInWorker = async (entry: Proof, secret: () => Bytes): Promise<KeyDetails> =>
  (await queued(() => ({ publicPartOf: entry, secret: secret().slice() }))).details!;
