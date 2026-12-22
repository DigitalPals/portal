import { createEffect, createRoot, createSignal } from "solid-js";
import type { VaultKey } from "../api/types";
import { plain } from "../data/patch";
import { sync } from "../data/sync";
import { checkInWorker } from "./client";
import { entriesOf } from "./entries";
import { currentSecret, vaultAccess } from "./vault";

// Portal desktop encrypts with a secret of its own, so the vault can hold keys that
// the passkey does not open. Only trying tells which, and a try takes a tenth of a
// second, so the results are kept until the vault closes.

const [tried, setTried] = createSignal<ReadonlyMap<string, boolean>>(new Map());
// The next sign-in can have another secret, after a passkey reset.
createRoot(() => createEffect(() => { if (vaultAccess() !== "unlocked") setTried(new Map()); }));
const proof = ({ encryption, fingerprint }: VaultKey) => plain({ encryption, fingerprint });
const id = (key: VaultKey): string => JSON.stringify(proof(key));

/** Known not to open. An entry that was not tried yet is not. */
const isClosedEntry = (entry: VaultKey): boolean => tried().get(id(entry)) === false;
/** The passkey opens no entry of this key. */
export function isClosed(key: VaultKey): boolean {
  const entries = entriesOf(key.id);
  return entries.length > 0 && entries.every(isClosedEntry);
}
/** Other devices only know the entry that hosts name, and that one is not ours. */
export const isForeign = isClosedEntry;

async function tryEntry(entry: VaultKey): Promise<boolean> {
  const name = id(entry);
  if (!tried().has(name)) {
    const secret = currentSecret();
    const [opens] = await checkInWorker([proof(entry)], currentSecret);
    // A passkey reset elsewhere can change the secret meanwhile.
    if (currentSecret() !== secret) return tryEntry(entry);
    setTried((map) => new Map([...map, [name, opens!]]));
  }
  return tried().get(name) === true;
}

export async function opensKey(key: VaultKey): Promise<boolean> {
  for (const entry of entriesOf(key.id)) if (await tryEntry(entry)) return true;
  return false;
}

/** Try the whole open vault, one by one. */
export async function findClosedKeys(): Promise<void> {
  for (const entry of [...sync.services.vault.payload.keys]) {
    if (vaultAccess() !== "unlocked") return;
    await tryEntry(entry);
  }
}
