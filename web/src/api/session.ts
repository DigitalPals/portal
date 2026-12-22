import { createSignal } from "solid-js";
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
    // The data layer copes with a Hub that is away, so an open app stays as it is.
    else if (session().state !== "signed-in") setSession({ state: "unreachable", message: (error as Error).message });
  }
}

const fromBase64Url = (value: string): Uint8Array<ArrayBuffer> => {
  const text = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
};
const toBase64Url = (buffer: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

interface CeremonyStart {
  flow_id: string;
  public_key: { publicKey: Record<string, unknown> & { challenge: string; allowCredentials?: { id: string; type: "public-key" }[] } };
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
    },
  })) as PublicKeyCredential;
  const response = credential.response as AuthenticatorAssertionResponse;
  const { key, ...user } = await api<User & { key: string }>("POST", "/api/web/session/finish", {
    flow_id: start.flow_id,
    credential: {
      id: credential.id,
      rawId: toBase64Url(credential.rawId),
      type: credential.type,
      extensions: {},
      response: {
        clientDataJSON: toBase64Url(response.clientDataJSON),
        authenticatorData: toBase64Url(response.authenticatorData),
        signature: toBase64Url(response.signature),
        ...(response.userHandle ? { userHandle: toBase64Url(response.userHandle) } : {}),
      },
    },
  });
  setSessionKey(key);
  setSession({ state: "signed-in", user });
}

let mayLeave = async (): Promise<boolean> => true;
/** Asked before the user signs out here, for example about unsaved changes. */
export const guardSignOut = (guard: () => Promise<boolean>): void => { mayLeave = guard; };

const leave = () => { setSessionKey(""); setSession({ state: "signed-out", chosen: true }); };

/** Without its key the cookie opens nothing, so this works without the Hub too. */
export async function signOut(): Promise<void> {
  if (!await mayLeave()) return;
  await request("DELETE", "/api/web/session", undefined, AbortSignal.timeout(5000)).catch(() => {});
  leave();
}

/** Ends the sign-in of every browser, this one included. Only the Hub can do that, so it throws when the Hub is away. */
export async function signOutEverywhere(): Promise<void> {
  if (!await mayLeave()) return;
  await request("DELETE", "/api/web/session?everywhere=true", undefined, AbortSignal.timeout(15_000));
  leave();
}
