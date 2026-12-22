import type { VaultKey } from "../api/types";
import { sync } from "../data/sync";

// The old desktop app encrypted with a secret of its own, and the passkey opens another
// one. A key that both use is therefore in the vault twice, with the same
// fingerprint, and neither client breaks the entry of the other. People see one key.

const all = (): VaultKey[] => sync.services.vault.payload.keys;
const same = (a: VaultKey, b: VaultKey): boolean => a.id === b.id || (Boolean(a.fingerprint) && a.fingerprint === b.fingerprint);

/** Every key once. The oldest entry stands for the key: hosts name that one, for every client. */
export const vaultKeys = (): VaultKey[] => all().filter((key, at, keys) => keys.findIndex((other) => same(key, other)) === at);

/** All entries of the key that has an entry with this ID, the latest first. */
export function entriesOf(id: string | undefined): VaultKey[] {
  const key = all().find((item) => item.id === id);
  return key ? all().filter((item) => same(item, key)).reverse() : [];
}

export const vaultKey = (id: string | undefined): VaultKey | undefined => entriesOf(id).at(-1);
