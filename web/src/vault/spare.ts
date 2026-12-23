import { ApiError, api } from "../api/http";
import { askPasskey, type PasskeyKey } from "./passkey";
import { checkVault, currentSecret, give, unlockVault } from "./vault";

// A second passkey is only a spare when it opens the vault too. The vault's secret is
// sealed for each passkey, so for a new one that has to be done while the vault is open.

/** `key` is what the passkey itself answered. */
export async function shareVault(key: PasskeyKey): Promise<void> {
  // After a passkey reset in another browser, the secret in this page is of no use to anybody.
  await checkVault();
  // A vault that has no secret yet gets its first one here, and this passkey opens it.
  await unlockVault(key);
  try {
    await give(key, currentSecret());
  } catch (error) {
    // It has its copy already: from the line above, or because only the answer was lost.
    if (!(error instanceof ApiError && error.status === 409 && await hasCopy(key.credential))) throw error;
  }
  await checkVault();
}

async function hasCopy(credential: string): Promise<boolean> {
  const { passkeys } = await api<{ passkeys: { credential_id: string; sealed_secret: string | null }[] }>("GET", "/api/vault/passkeys");
  return passkeys.some((item) => item.credential_id === credential && item.sealed_secret);
}

/** For a passkey that is there already. When the vault is locked here, the passkey that opens it answers first, and then this one. */
export async function shareVaultWith(credential: string): Promise<void> {
  await unlockVault();
  await shareVault(await askPasskey([credential]));
}
