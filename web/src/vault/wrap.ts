import { fromBase64, toBase64, type Bytes } from "./bytes";

// How the vault secret travels to a new device: RSA-OAEP with SHA-256, but with
// SHA-1 in the mask function (src/hub/vault_enrollment.rs, the Android keystore's
// default). WebCrypto cannot mix the two, so the RSA step is done here.

const RSA = { name: "RSA-OAEP", hash: "SHA-256" };
const HASH = 32;

const toBig = (bytes: Uint8Array): bigint => {
  let hex = "0x0";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return BigInt(hex);
};
const toBytes = (value: bigint, length: number): Bytes => {
  const hex = value.toString(16).padStart(length * 2, "0");
  return Uint8Array.from({ length }, (_, at) => parseInt(hex.slice(at * 2, at * 2 + 2), 16));
};
const fromUrl = (text: string): bigint => {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  return toBig(fromBase64(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")));
};
function power(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  for (base %= modulus; exponent; exponent >>= 1n) {
    if (exponent & 1n) result = result * base % modulus;
    base = base * base % modulus;
  }
  return result;
}

async function mask(target: Bytes, seed: Bytes): Promise<void> {
  const block = new Uint8Array(seed.length + 4);
  block.set(seed);
  for (let at = 0, count = 0; at < target.length; at += 20, count++) {
    new DataView(block.buffer).setUint32(seed.length, count);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", block));
    for (let i = 0; i < 20 && at + i < target.length; i++) target[at + i]! ^= digest[i]!;
  }
  block.fill(0);
}
const emptyLabel = async (): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(0)));

/** Encrypt the vault secret for another device, exactly like the desktop's approve(). */
export async function wrapSecret(publicKey: string, secret: Bytes): Promise<string> {
  let jwk: JsonWebKey;
  try {
    jwk = await crypto.subtle.exportKey("jwk", await crypto.subtle.importKey("spki", fromBase64(publicKey), RSA, true, ["encrypt"]));
  } catch {
    throw new Error("This device sent a key that cannot be used. Ask for access again on that device.");
  }
  const n = fromUrl(jwk.n!);
  const size = Math.ceil(n.toString(16).length / 2);
  if (size < 256 || secret.length > size - 2 * HASH - 2) throw new Error("The key of this device is too short to be safe.");
  const block = new Uint8Array(size);
  const seed = block.subarray(1, 1 + HASH), data = block.subarray(1 + HASH);
  crypto.getRandomValues(seed);
  data.set(await emptyLabel());
  data[data.length - secret.length - 1] = 1;
  data.set(secret, data.length - secret.length);
  await mask(data, seed);
  await mask(seed, data);
  const wrapped = toBytes(power(toBig(block), fromUrl(jwk.e!), n), size);
  block.fill(0);
  return toBase64(wrapped);
}
