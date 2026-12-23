import { vi } from "vitest";
import { keyOf, type PasskeyKey } from "../src/vault/passkey";

/** A passkey as a browser shows it. `opens: false` is one without the PRF extension. */
export class FakePasskey {
  readonly #secret = crypto.getRandomValues(new Uint8Array(32));
  constructor(readonly id: string, readonly opens = true) {}
  /** What it answers to our question. It must never leave the browser. */
  answer = (): string => Buffer.from(this.#secret).toString("base64");
  credential = (): PublicKeyCredential => ({
    id: this.id, rawId: Buffer.from(this.id, "base64url"), type: "public-key",
    response: { clientDataJSON: new Uint8Array([1]), authenticatorData: new Uint8Array([2]), signature: new Uint8Array([3]), userHandle: null },
    getClientExtensionResults: () => (this.opens ? { prf: { results: { first: this.#secret.slice().buffer } } } : { prf: {} }),
  }) as unknown as PublicKeyCredential;
  key = async (): Promise<PasskeyKey> => (await keyOf(this.credential()))!;
  /** What a browser gives when it has just made this passkey. Only some let it answer right away. */
  made = (answers: boolean): PublicKeyCredential => ({
    id: this.id, rawId: Buffer.from(this.id, "base64url"), type: "public-key",
    response: { clientDataJSON: new Uint8Array([1]), attestationObject: new Uint8Array([4]), getTransports: () => ["usb"] },
    getClientExtensionResults: () => ({ prf: { enabled: this.opens, ...(this.opens && answers && { results: { first: this.#secret.slice().buffer } }) } }),
  }) as unknown as PublicKeyCredential;
}

/** The passkeys in this browser. The first one that is allowed answers; without one the user closes the question. */
export const wallet = {
  passkeys: [] as FakePasskey[], asked: [] as PublicKeyCredentialRequestOptions[], wait: undefined as Promise<void> | undefined,
  /** The places where the next new passkeys end up. A string is the name of an error. */
  places: [] as (FakePasskey | string)[], answersWhenMade: false, wanted: [] as PublicKeyCredentialCreationOptions[],
};
vi.stubGlobal("navigator", { credentials: { create: async ({ publicKey }: { publicKey: PublicKeyCredentialCreationOptions }) => {
  wallet.wanted.push(publicKey);
  const place = wallet.places.shift();
  if (!(place instanceof FakePasskey)) throw new DOMException("No.", place ?? "NotAllowedError");
  wallet.passkeys.push(place);
  return place.made(wallet.answersWhenMade);
}, get: async ({ publicKey }: { publicKey: PublicKeyCredentialRequestOptions }) => {
  wallet.asked.push(publicKey);
  await wallet.wait;
  const allowed = publicKey.allowCredentials?.map((item) => Buffer.from(item.id as Uint8Array).toString("base64url"));
  const found = wallet.passkeys.find((item) => !allowed?.length || allowed.includes(item.id));
  if (!found) throw new DOMException("The operation either timed out or was not allowed.", "NotAllowedError");
  return found.credential();
} } });
