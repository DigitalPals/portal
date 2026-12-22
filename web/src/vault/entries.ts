import type { VaultKey } from "../api/types";
import { sync } from "../data/sync";

export const vaultKeys = (): VaultKey[] => sync.services.vault.payload.keys;
export const vaultKey = (id: string | undefined): VaultKey | undefined => vaultKeys().find((key) => key.id === id);
