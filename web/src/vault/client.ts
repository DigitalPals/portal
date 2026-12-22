import type { VaultEncryption } from "../api/types";
import type { Bytes } from "./bytes";
import type { Proof } from "./cipher";
import type { Reply, Request } from "./worker";

// Talks to the vault worker, one request at a time: each one takes 64 MB. The
// worker starts with the first request and stops after a quiet moment, which also
// gives that memory back.

/** The entry was encrypted with another secret. */
export class ClosedKey extends Error {}

const IDLE = 20_000;
let worker: Worker | undefined;
let last: Promise<unknown> = Promise.resolve();
let idle: ReturnType<typeof setTimeout> | undefined;
let abort: ((reason: Error) => void) | undefined;

function ask(request: Request): Promise<Reply> {
  clearTimeout(idle);
  const current = (worker ??= new Worker(new URL("./worker.ts", import.meta.url), { type: "module", name: "vault" }));
  return new Promise<Reply>((resolve, reject) => {
    abort = reject;
    current.onmessage = ({ data }: MessageEvent<Reply>) => (data.error ? reject(new (data.closed ? ClosedKey : Error)(data.error)) : resolve(data));
    current.onerror = () => {
      reject(new Error("The vault could not start in this browser. Reload the page and try again."));
      stopWorker();
    };
    // Moved, not copied, so no second copy of a secret stays behind here.
    current.postMessage(request, "encrypt" in request ? [request.secret.buffer, request.encrypt.buffer] : [request.secret.buffer]);
  }).finally(() => {
    abort = undefined;
    idle = setTimeout(stopWorker, IDLE);
  });
}

function queued(request: () => Request): Promise<Reply> {
  const next = last.then(() => ask(request()));
  last = next.catch(() => {});
  return next;
}

/** `secret` is read when the request's turn comes, so a sign-out in between stops it. */
export const decryptInWorker = async (entry: Proof, secret: () => Bytes): Promise<Bytes> =>
  (await queued(() => ({ decrypt: entry, secret: secret().slice() }))).bytes!;
export const encryptInWorker = async (plaintext: Bytes, secret: () => Bytes): Promise<VaultEncryption> =>
  (await queued(() => ({ encrypt: plaintext, secret: secret().slice() }))).encryption!;
export const checkInWorker = async (entries: Proof[], secret: () => Bytes): Promise<boolean[]> =>
  (await queued(() => ({ entries, secret: secret().slice() }))).opens!;

export function stopWorker(): void {
  clearTimeout(idle);
  worker?.terminate();
  worker = undefined;
  abort?.(new Error("The vault is locked."));
}
