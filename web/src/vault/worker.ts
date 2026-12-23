import type { VaultEncryption } from "../api/types";
import type { Bytes } from "./bytes";
import { encrypt, openEntry, publicPart, sealPassword, tryEntries, VaultError, WrongSecret, type Label, type Proof } from "./cipher";
import type { KeyDetails } from "./openssh";

/** `plaintext` is what has to be encrypted. */
export type Request = { secret: Bytes; plaintext?: Bytes } & (
  | { decrypt: Proof } | { entries: Proof[] } | { publicPartOf: Proof } | { encrypt: "key" } | { encrypt: "password"; label: Label; before?: Proof }
);
export type Reply = { bytes?: Bytes; encryption?: VaultEncryption; opens?: boolean[]; details?: KeyDetails; error?: string; closed?: boolean };

// One request at a time: the page waits for the reply before it sends the next.
self.onmessage = async ({ data }: MessageEvent<Request>) => {
  let reply: Reply;
  try {
    reply = "decrypt" in data ? { bytes: await openEntry(data.decrypt, data.secret) }
      : "entries" in data ? { opens: await tryEntries(data.entries, data.secret) }
      : "publicPartOf" in data ? { details: await publicPart(data.publicPartOf, data.secret) }
      : { encryption: data.encrypt === "key" ? await encrypt(data.plaintext!, data.secret) : await sealPassword(data.label, data.plaintext, data.before, data.secret) };
  } catch (error) {
    // Only known messages leave the worker; a library error could quote its input.
    reply = { error: error instanceof VaultError ? error.message : "This browser could not run the vault encryption.", closed: error instanceof WrongSecret };
  }
  data.secret.fill(0);
  data.plaintext?.fill(0);
  self.postMessage(reply, { transfer: reply.bytes ? [reply.bytes.buffer] : [] });
};
