import type { VaultEncryption } from "../api/types";
import type { Bytes } from "./bytes";
import { encrypt, openEntry, tryEntries, VaultError, WrongSecret, type Proof } from "./cipher";

export type Request = { secret: Bytes } & ({ decrypt: Proof } | { encrypt: Bytes } | { entries: Proof[] });
export type Reply = { bytes?: Bytes; encryption?: VaultEncryption; opens?: boolean[]; error?: string; closed?: boolean };

// One request at a time: the page waits for the reply before it sends the next.
self.onmessage = async ({ data }: MessageEvent<Request>) => {
  let reply: Reply;
  try {
    reply = "decrypt" in data ? { bytes: await openEntry(data.decrypt, data.secret) }
      : "encrypt" in data ? { encryption: await encrypt(data.encrypt, data.secret) }
      : { opens: await tryEntries(data.entries, data.secret) };
  } catch (error) {
    // Only known messages leave the worker; a library error could quote its input.
    reply = { error: error instanceof VaultError ? error.message : "This browser could not run the vault encryption.", closed: error instanceof WrongSecret };
  }
  data.secret.fill(0);
  if ("encrypt" in data) data.encrypt.fill(0);
  self.postMessage(reply, { transfer: reply.bytes ? [reply.bytes.buffer] : [] });
};
