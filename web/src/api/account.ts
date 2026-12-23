import type { PasskeyKey } from "../vault/passkey";
import { ApiError, api } from "./http";
import { CONFIRM, prove, takePasskeyKey } from "./session";

// The owner's passkeys and signed-in browsers. Only the settings page needs this.

export interface Passkey {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
  opens_vault: boolean;
  /** How the browser knows it. */
  credential_id: string;
  /** It signed in here. */
  this: boolean;
}
export interface Browser {
  id: string;
  name: string;
  created_at: string;
  last_seen_at: string;
  locked: boolean;
  this: boolean;
}
export interface Account { passkeys: Passkey[]; browsers: Browser[]; lock: { after_minutes: number | null } }

export const readAccount = (): Promise<Account> => api<Account>("GET", "/api/account");

/** The owner shows a passkey. Gives what it opens the vault with, or null when it can't. `signal` puts the question away. */
export async function confirm(signal?: AbortSignal): Promise<PasskeyKey | null> {
  await prove(CONFIRM, signal);
  return takePasskeyKey() ?? null;
}

/** Does what a stolen sign-in must not be able to do. The passkey is only asked when nobody showed one in the last minutes. */
export async function confirmed<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (!(error instanceof ApiError && error.code === "confirm")) throw error;
    await confirm(signal);
    return action();
  }
}
