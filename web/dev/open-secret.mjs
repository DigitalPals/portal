import { constants, createHash, privateDecrypt } from "node:crypto";

/**
 * What a device does with the vault secret that was wrapped for it: RSA-OAEP with
 * SHA-256 and MGF1 with SHA-1, like the Android keystore. Node cannot mix the two
 * by itself. For tests.
 */
export function openSecret(privateKey, wrapped) {
  const block = privateDecrypt({ key: privateKey, padding: constants.RSA_NO_PADDING }, Buffer.from(wrapped, "base64"));
  const mask = (seed, length) => Buffer.concat(Array.from({ length: Math.ceil(length / 20) }, (_, n) => createHash("sha1").update(seed).update(Buffer.from([0, 0, 0, n])).digest())).subarray(0, length);
  const xor = (a, b) => Buffer.from(a.map((byte, at) => byte ^ b[at]));
  const seed = xor(block.subarray(1, 33), mask(block.subarray(33), 32));
  const data = xor(block.subarray(33), mask(seed, block.length - 33));
  const start = data.indexOf(1, 32);
  if (block[0] || start < 0 || !data.subarray(0, 32).equals(createHash("sha256").digest()) || data.subarray(32, start).some(Boolean)) throw new Error("not wrapped for this key");
  return data.subarray(start + 1).toString();
}
