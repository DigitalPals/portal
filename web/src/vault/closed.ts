import { createEffect, createRoot, createSignal } from "solid-js";
import type { VaultKey } from "../api/types";
import { plain } from "../data/patch";
import { sync } from "../data/sync";
import { checkInWorker } from "./client";
import { currentSecret, vaultAccess } from "./vault";

// After a passkey reset the vault has a new secret, and holds keys that the passkey does
// not open. Only trying tells which, and a try takes a tenth of a second, so the results
// are kept until the vault closes.

const [tried, setTried] = createSignal<ReadonlyMap<string, boolean>>(new Map());
// The next sign-in can have another secret, after a passkey reset.
createRoot(() => createEffect(() => { if (vaultAccess() !== "unlocked") setTried(new Map()); }));
const proof = ({ encryption, fingerprint }: VaultKey) => plain({ encryption, fingerprint });
const id = (key: VaultKey): string => JSON.stringify(proof(key));

/** Known not to open. A key that was not tried yet is not. */
export const isClosed = (key: VaultKey): boolean => tried().get(id(key)) === false;

export async function opensKey(entry: VaultKey): Promise<boolean> {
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

/** Try the whole open vault, one by one. */
export async function findClosedKeys(): Promise<void> {
  for (const entry of [...sync.services.vault.payload.keys]) {
    if (vaultAccess() !== "unlocked") return;
    await opensKey(entry);
  }
}
