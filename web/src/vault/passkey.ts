import { fromBase64, fromBase64Url, toBase64, utf8, type Bytes } from "./bytes";

// A passkey can turn a text into a secret that only it can make, the same one every
// time (the WebAuthn PRF extension). The vault secret is sealed with that. The Hub
// keeps what is sealed; the passkey's answer never leaves this browser.

/** Goes with every sign-in, so that the passkey opens the vault in the same step. */
export const PRF = { prf: { eval: { first: utf8("Portal vault") } } };

export interface PasskeyKey {
  /** The ID of the passkey, as browsers and the Hub write it. */
  credential: string;
  /** Scripts can use it but not read it. */
  key: CryptoKey;
}

/** Such a passkey was saved somewhere that can't do this, or made before the Hub asked for it. */
export const CANNOT_OPEN = "Your passkey can sign in, but it can't open a vault. You need a new passkey: choose Reset owner passkey in Portal's Hub setup, or run portal-hub owner-setup --mode reset on the server. Save it in Google Password Manager, iCloud Keychain, 1Password or on a security key.";

/** The key behind the answer of a passkey. Undefined when the passkey or the browser cannot do this. */
export async function keyOf(credential: PublicKeyCredential): Promise<PasskeyKey | undefined> {
  const answer = credential.getClientExtensionResults().prf?.results?.first;
  if (!answer) return undefined;
  const bytes = ArrayBuffer.isView(answer) ? new Uint8Array(answer.buffer as ArrayBuffer, answer.byteOffset, answer.byteLength) : new Uint8Array(answer as ArrayBuffer);
  const base = await crypto.subtle.importKey("raw", bytes, "HKDF", false, ["deriveKey"]);
  bytes.fill(0);
  const key = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8("Portal vault secret") },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  return { credential: credential.id, key };
}

/** Ask for one of these passkeys, only for its key. Signing in is something else. */
export async function askPasskey(ids: string[]): Promise<PasskeyKey> {
  const credential = await navigator.credentials.get({ publicKey: {
    challenge: crypto.getRandomValues(new Uint8Array(32)),
    allowCredentials: ids.map((id) => ({ type: "public-key", id: fromBase64Url(id) })),
    // The answer depends on it. The Hub asks for it at every sign-in too.
    userVerification: "required",
    extensions: PRF,
  } }) as PublicKeyCredential;
  const key = await keyOf(credential);
  if (!key) throw new Error(CANNOT_OPEN);
  return key;
}

const IV = 12;
export async function seal({ key }: PasskeyKey, secret: Bytes): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, secret));
  const all = new Uint8Array(IV + sealed.length);
  all.set(iv);
  all.set(sealed, IV);
  return toBase64(all);
}
export async function unseal({ key }: PasskeyKey, sealed: string): Promise<Bytes> {
  const all = fromBase64(sealed);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.subarray(0, IV) }, key, all.subarray(IV)));
}

/** Tells the Hub whether two passkeys get the same secret. It says nothing about the secret, which is random. */
export async function secretId(secret: Bytes): Promise<string> {
  const tag = utf8("Portal vault secret ID");
  const text = new Uint8Array(tag.length + secret.length);
  text.set(tag);
  text.set(secret, tag.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", text));
  text.fill(0);
  return toBase64(digest.subarray(0, 15));
}

/** 256 random bits as text, like Portal desktop makes them. */
export function newSecret(): Bytes {
  const random = crypto.getRandomValues(new Uint8Array(32));
  const secret = utf8(toBase64(random));
  random.fill(0);
  return secret;
}
