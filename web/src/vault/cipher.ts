import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { argon2id } from "hash-wasm";
import type { VaultEncryption } from "../api/types";
import { fromBase64, MAX_KEY_BYTES, toBase64, type Bytes } from "./bytes";
import { cleanPrivateKey, keyDetails } from "./openssh";

// The desktop's vault format (src/hub/vault.rs): Argon2id over the vault secret,
// then XChaCha20-Poly1305 without associated data. Runs in the worker.

const KDF = { algorithm: "Argon2id", memory_kib: 64 * 1024, iterations: 3, parallelism: 1 };
const CIPHER = "XChaCha20Poly1305";

/** The message is safe to show. */
export class VaultError extends Error {}
/** Encrypted with another secret: by Portal desktop, or before a passkey reset. A damaged entry looks the same. */
export class WrongSecret extends VaultError {}
const wrongSecret = "Your passkey can't open this key. It was added in Portal desktop or before a passkey reset. Choose its key file once, and your passkey opens it in every browser.";
const unknownFormat = "This key was encrypted in a way this version does not support. Update Portal Hub.";
const damaged = "This key is damaged. Add it to the vault again.";

const derive = (secret: Bytes, salt: Bytes, kdf: VaultEncryption["kdf"]): Promise<Uint8Array> =>
  argon2id({
    password: secret, salt, parallelism: kdf.parallelism, iterations: kdf.iterations, memorySize: kdf.memory_kib,
    hashLength: 32, outputType: "binary",
  });

// Synced data must not be able to take gigabytes of memory or minutes of time.
const within = (value: number, min: number, max: number) => Number.isInteger(value) && value >= min && value <= max;
const acceptable = (kdf: VaultEncryption["kdf"]) =>
  within(kdf.parallelism, 1, 4) && within(kdf.iterations, 1, 10) && within(kdf.memory_kib, 8 * kdf.parallelism, 256 * 1024);

export async function decrypt(encryption: VaultEncryption, secret: Bytes): Promise<Bytes> {
  const { kdf, cipher } = encryption;
  if (!kdf || !cipher) throw new VaultError(damaged);
  if (cipher !== CIPHER || kdf?.algorithm !== KDF.algorithm || !acceptable(kdf)) throw new VaultError(unknownFormat);
  if (!(encryption.ciphertext_base64?.length <= (MAX_KEY_BYTES + 64) * 4 / 3)) throw new VaultError(damaged);
  let salt: Bytes, nonce: Bytes, ciphertext: Bytes;
  try {
    [salt, nonce, ciphertext] = [encryption.salt_base64, encryption.nonce_base64, encryption.ciphertext_base64].map(fromBase64) as [Bytes, Bytes, Bytes];
  } catch {
    throw new VaultError(damaged);
  }
  if (nonce.length !== 24 || !within(salt.length, 8, 64) || ciphertext.length < 16) throw new VaultError(damaged);
  const key = await derive(secret, salt, kdf);
  try {
    return xchacha20poly1305(key, nonce).decrypt(ciphertext) as Bytes;
  } catch {
    throw new WrongSecret(wrongSecret);
  } finally {
    key.fill(0);
  }
}

/** A vault entry to try a secret on. Other clients wrote it, so anything can be missing. */
export interface Proof { encryption?: VaultEncryption; fingerprint?: string }

/** Decrypt a private key. What the entry says about its key can be wrong, and the wrong key must not go to a server. */
export async function openEntry({ encryption, fingerprint }: Proof, secret: Bytes): Promise<Bytes> {
  const bytes = await decrypt(encryption ?? {} as VaultEncryption, secret);
  if (!fingerprint || await holds(new TextDecoder().decode(bytes), fingerprint)) return bytes;
  bytes.fill(0);
  throw new VaultError("This is not the key that the vault says it is. Delete it and add it again.");
}

/** For each entry whether `secret` opens it and it holds the key it names. */
export async function tryEntries(entries: Proof[], secret: Bytes): Promise<boolean[]> {
  const opens: boolean[] = [];
  for (const entry of entries) {
    try {
      (await openEntry(entry, secret)).fill(0);
      opens.push(true);
    } catch (error) {
      // Too little memory, for example, says nothing about the secret.
      if (!(error instanceof VaultError)) throw error;
      opens.push(false);
    }
  }
  return opens;
}

async function holds(text: string, fingerprint: string): Promise<boolean> {
  try {
    // Without details it is an older kind of key file, which the desktop can read and this client cannot.
    const details = await keyDetails(cleanPrivateKey(text));
    return !details || details.fingerprint === fingerprint;
  } catch {
    return false; // not a key
  }
}

export async function encrypt(plaintext: Bytes, secret: Bytes): Promise<VaultEncryption> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const nonce = crypto.getRandomValues(new Uint8Array(24));
  const key = await derive(secret, salt, KDF);
  try {
    return {
      kdf: { ...KDF },
      salt_base64: toBase64(salt),
      cipher: CIPHER,
      nonce_base64: toBase64(nonce),
      ciphertext_base64: toBase64(xchacha20poly1305(key, nonce).encrypt(plaintext)),
    };
  } finally {
    key.fill(0);
  }
}
