import { fromBase64, MAX_KEY_BYTES, toBase64, type Bytes } from "./bytes";

export interface KeyDetails { public_key: string; fingerprint: string; algorithm: string }

/** Check a pasted or dropped private key and bring it in the form ssh-keygen writes. The errors are for the user. */
export function cleanPrivateKey(input: string): string {
  const text = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  if (!text) throw new Error("Paste a private key or choose a key file.");
  if (text.length > MAX_KEY_BYTES) throw new Error("This file is too large for a private key.");
  if (text.startsWith("PuTTY-User-Key-File")) {
    throw new Error("PuTTY keys (.ppk) are not supported. Open the key in PuTTYgen and use Conversions > Export OpenSSH key.");
  }
  if (/^(ssh|ecdsa|sk)-[\w@.-]+ AAAA/.test(text) || /^-+ ?BEGIN [\w ]*PUBLIC KEY/.test(text)) {
    throw new Error("This is a public key. Choose the private key, usually the file without .pub.");
  }
  const kind = /^-----BEGIN ([A-Z0-9 ]+)-----\n/.exec(text)?.[1];
  if (!kind?.endsWith("PRIVATE KEY")) throw new Error("This is not a private key. It should begin with -----BEGIN OPENSSH PRIVATE KEY-----.");
  if (!["OPENSSH ", "RSA ", "EC ", "ENCRYPTED ", ""].includes(kind.slice(0, -"PRIVATE KEY".length))) {
    throw new Error("This type of private key is not supported. Use an Ed25519, ECDSA or RSA key.");
  }
  if (!text.includes(`\n-----END ${kind}-----`)) throw new Error("This private key is incomplete. Copy it again, including the last line.");
  return text + "\n";
}

/**
 * Public details of an openssh-key-v1 file. That part is readable without the
 * passphrase. Other formats return undefined; only the desktop can read those.
 */
export async function keyDetails(privateKey: string): Promise<KeyDetails | undefined> {
  const body = /^-----BEGIN OPENSSH PRIVATE KEY-----\n([\s\S]+?)\n-----END/.exec(privateKey)?.[1];
  if (body === undefined) return undefined;
  const broken = new Error("This private key is damaged. Copy it again from the original file.");
  let file: Bytes;
  try { file = fromBase64(body.replace(/\s/g, "")); } catch { throw broken; }
  const magic = "openssh-key-v1\0";
  const view = new DataView(file.buffer);
  let at = magic.length;
  const number = () => {
    if (at + 4 > file.length) throw broken;
    at += 4;
    return view.getUint32(at - 4);
  };
  const field = () => {
    const length = number();
    if (at + length > file.length) throw broken;
    at += length;
    return file.subarray(at - length, at);
  };
  if (new TextDecoder("latin1").decode(file.subarray(0, magic.length)) !== magic) throw broken;
  field(); field(); field(); // cipher, KDF, KDF options
  if (number() !== 1) throw new Error("This file holds more than one key. Add them one by one.");
  const blob = field().slice();
  if (field().length < 8) throw broken; // the private part
  file.fill(0);
  if (blob.length < 4) throw broken;
  const size = new DataView(blob.buffer).getUint32(0);
  const algorithm = new TextDecoder().decode(blob.subarray(4, 4 + size));
  if (!/^[\w@.-]+$/.test(algorithm) || 4 + size > blob.length) throw broken;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", blob));
  return { public_key: `${algorithm} ${toBase64(blob)}`, fingerprint: "SHA256:" + toBase64(digest).replace(/=+$/, ""), algorithm };
}
