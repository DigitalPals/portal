import { toBase64, utf8, type Bytes } from "./bytes";

// A new Ed25519 key, in the file that ssh-keygen would write (openssh-key-v1, without a
// passphrase). The browser makes the key itself. It is nowhere else until it is in the vault.

const TYPE = "ssh-ed25519";
/** What comes before the 32 secret bytes in the PKCS #8 form of such a key (RFC 8410). */
const PKCS8 = [0x30, 0x2e, 2, 1, 0, 0x30, 5, 6, 3, 0x2b, 0x65, 0x70, 4, 0x22, 4, 0x20];

const generate = (extractable: boolean) => crypto.subtle.generateKey("Ed25519", extractable, ["sign", "verify"]) as Promise<CryptoKeyPair>;

/** Chrome before 137, Firefox before 129 and Safari before 17 can't. */
export const canMakeKeys = (): Promise<boolean> => generate(false).then(() => true, () => false);

/** The text of a private key file. `comment` tells people which key it is. */
export async function makeKey(comment: string): Promise<string> {
  const { privateKey, publicKey } = await generate(true);
  const secret = new Uint8Array(await crypto.subtle.exportKey("pkcs8", privateKey));
  try {
    if (secret.length !== PKCS8.length + 32 || PKCS8.some((byte, at) => secret[at] !== byte)) throw new Error("This browser makes keys in a form that Portal does not know.");
    return keyFile(secret.subarray(PKCS8.length), new Uint8Array(await crypto.subtle.exportKey("raw", publicKey)), comment);
  } finally {
    secret.fill(0);
  }
}

const number = (value: number): Uint8Array => { const bytes = new Uint8Array(4); new DataView(bytes.buffer).setUint32(0, value); return bytes; };
const field = (value: Uint8Array | string): Uint8Array => { const bytes = typeof value === "string" ? utf8(value) : value; return join([number(bytes.length), bytes]); };
function join(parts: Uint8Array[]): Bytes {
  const all = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) { all.set(part, at); at += part.length; }
  return all;
}

export function keyFile(secret: Uint8Array, publicKey: Uint8Array, comment: string): string {
  const blob = join([field(TYPE), field(publicKey)]);
  // Twice the same number: with a passphrase it would show whether that was right.
  const check = crypto.getRandomValues(new Uint8Array(4));
  const note = field(comment.replace(/[\x00-\x1f\x7f-\x9f]/g, ""));
  const size = 2 * check.length + blob.length + 4 + 64 + note.length;
  const padding = Uint8Array.from({ length: -size & 7 }, (_, at) => at + 1);
  // In one go, so that no other copy of the secret stays behind.
  const file = join([
    utf8("openssh-key-v1\0"), field("none"), field("none"), field(""), number(1), field(blob),
    number(size + padding.length), check, check, blob, number(64), secret, publicKey, note, padding,
  ]);
  const text = toBase64(file).replace(/.{70}(?=.)/g, "$&\n");
  file.fill(0);
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${text}\n-----END OPENSSH PRIVATE KEY-----\n`;
}
