import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { argon2id } from "hash-wasm";
import type { VaultEncryption } from "../api/types";
import { fromBase64, MAX_KEY_BYTES, toBase64, utf8, type Bytes } from "./bytes";
import { cleanPrivateKey, keyDetails, type KeyDetails } from "./openssh";

// The vault format: Argon2id over the vault secret,
// then XChaCha20-Poly1305 without associated data. Runs in the worker.

const KDF = { algorithm: "Argon2id", memory_kib: 64 * 1024, iterations: 3, parallelism: 1 };
const CIPHER = "XChaCha20Poly1305";

/** The message is safe to show. */
export class VaultError extends Error {}
/** Encrypted with another secret, before a passkey reset. A damaged entry looks the same. */
export class WrongSecret extends VaultError {}
const KEY = {
  wrongSecret: "Your passkey can't open this key. It was added before a passkey reset. Choose its key file once, and your passkey opens it in every browser.",
  unknownFormat: "This key was encrypted in a way this version does not support. Update Portal.",
  damaged: "This key is damaged. Add it to the vault again.",
};
const PASSWORD: typeof KEY = {
  wrongSecret: "Your passkey can't open this password. It was added before a passkey reset. Type it in again once, and your passkey opens it in every browser.",
  unknownFormat: "This password was encrypted in a way this version does not support. Update Portal.",
  damaged: "This password is damaged. Type it in again.",
};

const derive = (secret: Bytes, salt: Bytes, kdf: VaultEncryption["kdf"]): Promise<Uint8Array> =>
  argon2id({
    password: secret, salt, parallelism: kdf.parallelism, iterations: kdf.iterations, memorySize: kdf.memory_kib,
    hashLength: 32, outputType: "binary",
  });

// Synced data must not be able to take gigabytes of memory or minutes of time.
const within = (value: number, min: number, max: number) => Number.isInteger(value) && value >= min && value <= max;
const acceptable = (kdf: VaultEncryption["kdf"]) =>
  within(kdf.parallelism, 1, 4) && within(kdf.iterations, 1, 10) && within(kdf.memory_kib, 8 * kdf.parallelism, 256 * 1024);

export async function decrypt(encryption: VaultEncryption, secret: Bytes, { wrongSecret, unknownFormat, damaged } = KEY): Promise<Bytes> {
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

/** How the vault names a password, for everybody to read. It is also inside what is encrypted. */
export interface Label { id: string; name: string }
/** A vault entry to try a secret on: a password when it has a label. Other clients wrote it, so anything can be missing. */
export interface Proof { encryption?: VaultEncryption; fingerprint?: string; label?: Label }

/**
 * Decrypt a private key or a password. What the entry says about itself can be wrong: somebody with a
 * stolen login can change that. The wrong key must not go to a server, and neither must the wrong password.
 */
export async function openEntry({ encryption, fingerprint, label }: Proof, secret: Bytes): Promise<Bytes> {
  if (label) return utf8((await openPassword(encryption, label, secret)).password);
  const bytes = await decrypt(encryption ?? {} as VaultEncryption, secret);
  if (!fingerprint || await holds(new TextDecoder().decode(bytes), fingerprint)) return bytes;
  bytes.fill(0);
  throw new VaultError("This is not the key that the vault says it is. Delete it and add it again.");
}

/** For each entry whether `secret` opens it and it holds the key or the password it names. */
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

/** The public half, read from the key itself, because what the entry says could be about somebody else's key. */
export async function publicPart(entry: Proof, secret: Bytes): Promise<KeyDetails> {
  const bytes = await openEntry(entry, secret);
  try {
    const details = await keyDetails(cleanPrivateKey(new TextDecoder().decode(bytes))).catch(() => { throw new VaultError(KEY.damaged); });
    if (!details) throw new VaultError("This key file has an older format, so Portal can't see its public key. Convert the file with ssh-keygen -p -f and its name, and add it again.");
    return details;
  } finally {
    bytes.fill(0);
  }
}

/** What is encrypted of a password. A newer version can keep more in it. */
interface Contents extends Label { password: string }
/** The length of what is encrypted is a multiple of this. Else it would tell how long the password is. */
const BLOCK = 256;

async function openPassword(encryption: VaultEncryption | undefined, label: Label, secret: Bytes): Promise<Contents> {
  const bytes = await decrypt(encryption ?? {} as VaultEncryption, secret, PASSWORD);
  let contents: Contents;
  try {
    contents = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (typeof contents.password !== "string") throw new Error();
  } catch {
    throw new VaultError(PASSWORD.damaged);
  } finally {
    bytes.fill(0);
  }
  if (contents.id !== label.id || contents.name !== label.name) throw new VaultError("This is not the password that the vault says it is. Type it in again.");
  return contents;
}

/** Encrypt a password with its label. `before` is the entry that it replaces: what else is in there stays. */
export async function sealPassword(label: Label, password: Bytes | undefined, before: Proof | undefined, secret: Bytes): Promise<VaultEncryption> {
  const old = before?.label && await openPassword(before.encryption, before.label, secret);
  const text = utf8(JSON.stringify({ ...old, id: label.id, name: label.name, password: password ? new TextDecoder().decode(password) : old?.password }));
  // JSON does not mind spaces at the end.
  const bytes = new Uint8Array(Math.ceil((text.length + 1) / BLOCK) * BLOCK).fill(0x20);
  bytes.set(text);
  text.fill(0);
  try {
    return await encrypt(bytes, secret);
  } finally {
    bytes.fill(0);
  }
}

async function holds(text: string, fingerprint: string): Promise<boolean> {
  try {
    // Without details it is an older kind of key file, which this client cannot read.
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
