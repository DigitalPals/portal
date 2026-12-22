import { createSignal } from "solid-js";
import { fromBase64Url, toBase64Url } from "../vault/bytes";
import { keyOf, PRF, type PasskeyKey } from "../vault/passkey";
import { ApiError, api, onKeyChange, onUnauthorized, request, sessionKey, setSessionKey } from "./http";

// The browser is signed in with an HttpOnly cookie that page scripts cannot read,
// together with the session key (see http.ts). The passkey ceremony runs in the app
// itself, without a redirect.

export interface User { id: string; username: string }
export type SessionState =
  | { state: "checking" }
  /** `chosen`: the user signed out here. Otherwise the sign-in ended by itself or in another tab. */
  | { state: "signed-out"; chosen?: boolean }
  | { state: "unreachable"; message: string }
  | { state: "signed-in"; user: User };

const [session, setSession] = createSignal<SessionState>({ state: "checking" });
export { session };

const ended = () => { if (session().state === "signed-in") setSession({ state: "signed-out" }); };
onUnauthorized(ended);
onKeyChange(() => { if (sessionKey()) void checkSession(); else ended(); });

export async function checkSession(): Promise<void> {
  try {
    setSession({ state: "signed-in", user: await api<User>("GET", "/api/web/session", undefined, AbortSignal.timeout(15_000)) });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) setSession({ state: "signed-out" });
    // The data layer copes with a server that is away, so an open app stays as it is.
    else if (session().state !== "signed-in") setSession({ state: "unreachable", message: (error as Error).message });
  }
}

let passkeyKey: PasskeyKey | null | undefined;
/** What the passkey of the last sign-in opens the vault with, or null when it can't. Only the first to ask gets it. */
export function takePasskeyKey(): PasskeyKey | null | undefined {
  const key = passkeyKey;
  passkeyKey = undefined;
  return key;
}

interface CeremonyStart {
  flow_id: string;
  public_key: { publicKey: Record<string, unknown> & { challenge: string; extensions?: object; allowCredentials?: { id: string; type: "public-key" }[] } };
}

/** `signal` puts the browser's passkey question away. */
export async function signIn(signal?: AbortSignal): Promise<void> {
  const start = await api<CeremonyStart>("POST", "/api/web/session/start", {});
  const options = start.public_key.publicKey;
  const credential = (await navigator.credentials.get({
    signal,
    publicKey: {
      ...options,
      challenge: fromBase64Url(options.challenge),
      allowCredentials: options.allowCredentials?.map((item) => ({ ...item, id: fromBase64Url(item.id) })),
      extensions: { ...options.extensions, ...PRF },
    },
  })) as PublicKeyCredential;
  const opens = await keyOf(credential);
  const response = credential.response as AuthenticatorAssertionResponse;
  const { key, ...user } = await api<User & { key: string }>("POST", "/api/web/session/finish", {
    flow_id: start.flow_id,
    credential: {
      id: credential.id,
      rawId: toBase64Url(credential.rawId),
      type: credential.type,
      // The answer for the vault stays here: the server must never have it.
      extensions: {},
      response: {
        clientDataJSON: toBase64Url(response.clientDataJSON),
        authenticatorData: toBase64Url(response.authenticatorData),
        signature: toBase64Url(response.signature),
        ...(response.userHandle ? { userHandle: toBase64Url(response.userHandle) } : {}),
      },
    },
  });
  passkeyKey = opens ?? null;
  setSessionKey(key);
  setSession({ state: "signed-in", user });
}

let mayLeave = async (): Promise<boolean> => true;
/** Asked before the user signs out here, for example about unsaved changes. */
export const guardSignOut = (guard: () => Promise<boolean>): void => { mayLeave = guard; };

const leave = () => { setSessionKey(""); setSession({ state: "signed-out", chosen: true }); };

/** Without its key the cookie opens nothing, so this works without the server too. */
export async function signOut(): Promise<void> {
  if (!await mayLeave()) return;
  await request("DELETE", "/api/web/session", undefined, AbortSignal.timeout(5000)).catch(() => {});
  leave();
}

/** Ends the sign-in of every browser, this one included. Only the server can do that, so it throws when the server is away. */
export async function signOutEverywhere(): Promise<void> {
  if (!await mayLeave()) return;
  await request("DELETE", "/api/web/session?everywhere=true", undefined, AbortSignal.timeout(15_000));
  leave();
}
