import { constants, createHash, createPublicKey, publicEncrypt, randomBytes } from "node:crypto";

/** RSA-OAEP with SHA-256 and MGF1 with SHA-1, like the desktop's approve(). Node cannot mix the two by itself. */
export function wrapSecret(publicKeyBase64, secret) {
  const key = createPublicKey({ key: Buffer.from(publicKeyBase64, "base64"), format: "der", type: "spki" });
  const size = key.asymmetricKeyDetails.modulusLength / 8;
  const mask = (seed, length) => Buffer.concat(Array.from({ length: Math.ceil(length / 20) }, (_, n) => createHash("sha1").update(seed).update(Buffer.from([0, 0, 0, n])).digest())).subarray(0, length);
  const xor = (a, b) => Buffer.from(a.map((byte, at) => byte ^ b[at]));
  const seed = randomBytes(32);
  const data = Buffer.concat([createHash("sha256").digest(), Buffer.alloc(size - 66 - secret.length), Buffer.from([1]), secret]);
  const maskedData = xor(data, mask(seed, data.length));
  const block = Buffer.concat([Buffer.from([0]), xor(seed, mask(maskedData, 32)), maskedData]);
  return publicEncrypt({ key, padding: constants.RSA_NO_PADDING }, block).toString("base64");
}
