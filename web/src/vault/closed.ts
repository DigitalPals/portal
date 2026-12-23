import { createEffect, createRoot, createSignal } from "solid-js";
import { plain } from "../data/patch";
import type { Proof } from "./cipher";
import { checkInWorker } from "./client";
import { currentSecret, vaultAccess } from "./vault";

// After a passkey reset the vault has a new secret, and holds keys and passwords that the
// passkey does not open. Only trying tells which, and a try takes a tenth of a second, so
// the results are kept until the vault closes. A key of the vault is its own proof; for a
// password `proofOf` in passwords.ts makes one.

const [tried, setTried] = createSignal<ReadonlyMap<string, boolean>>(new Map());
// The next sign-in can have another secret, after a passkey reset.
createRoot(() => createEffect(() => { if (vaultAccess() !== "unlocked") setTried(new Map()); }));
const proof = ({ encryption, fingerprint, label }: Proof) => plain({ encryption, fingerprint, label });
const id = (entry: Proof): string => JSON.stringify(proof(entry));

/** Known not to open. An entry that was not tried yet is not. */
export const isClosed = (entry: Proof): boolean => tried().get(id(entry)) === false;

export async function opensKey(entry: Proof): Promise<boolean> {
  const name = id(entry);
  if (!tried().has(name)) {
    const secret = currentSecret();
    const [opens] = await checkInWorker([proof(entry)], currentSecret);
    // A passkey reset elsewhere can change the secret meanwhile.
    if (currentSecret() !== secret) return opensKey(entry);
    setTried((map) => new Map([...map, [name, opens!]]));
  }
  return tried().get(name) === true;
}

/** Try what is in the open vault, one by one. */
export async function findClosed(entries: Proof[]): Promise<void> {
  for (const entry of entries) {
    if (vaultAccess() !== "unlocked") return;
    await opensKey(entry);
  }
}
