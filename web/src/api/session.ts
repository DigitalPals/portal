import { createEffect, createRoot, createSignal } from "solid-js";
import { isInstalled } from "../lib/install";
import { fromBase64Url, toBase64Url } from "../vault/bytes";
import { keyOf, PRF, type PasskeyKey } from "../vault/passkey";
import { ApiError, api, onKeyChange, onLocked, onUnauthorized, request, sessionKey, setSessionKey } from "./http";

// The browser is signed in with an HttpOnly cookie that page scripts cannot read,
// together with the session key (see http.ts). The passkey ceremony runs in the app
// itself, without a redirect.

export interface User {
  id: string;
  username: string;
  /** Without it this browser never locks. */
  lock_after_minutes?: number;
  locked?: boolean;
}
export type SessionState =
  | { state: "checking" }
  /** `chosen`: the user signed out here. Otherwise the sign-in ended by itself or in another tab. */
  | { state: "signed-out"; chosen?: boolean }
  | { state: "unreachable"; message: string }
  /** Nobody was here for a while. The passkey opens it again. */
  | { state: "locked"; user: User }
  | { state: "signed-in"; user: User };

const [session, setSession] = createSignal<SessionState>({ state: "checking" });
export { session };

const enter = (user: User) => setSession({ state: user.locked ? "locked" : "signed-in", user });
const ended = () => { if ("user" in session()) setSession({ state: "signed-out" }); };
onUnauthorized(ended);
/** Hide everything until a passkey opens it, or the server says that it is open. */
export const lock = (): void => { const now = session(); if (now.state === "signed-in") setSession({ ...now, state: "locked" }); };
onLocked(() => {
  lock();
  return new Promise((resolve, reject) => createRoot((dispose) => createEffect(() => {
    const { state } = session();
    if (state === "signed-in") resolve();
    else if (state === "signed-out") reject(new ApiError("You signed out before this was done.", 401));
    else return;
    dispose();
  })));
});
onKeyChange(() => { if (sessionKey()) void checkSession(); else ended(); });

export async function checkSession(): Promise<void> {
  try {
    enter(await api<User>("GET", "/api/web/session", undefined, AbortSignal.timeout(15_000)));
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) setSession({ state: "signed-out" });
    // The data layer copes with a server that is away, so an open app stays as it is, and so does a locked one.
    else if (!("user" in session())) setSession({ state: "unreachable", message: (error as Error).message });
  }
}

let passkeyKey: PasskeyKey | null | undefined;
/** What the passkey that was asked last opens the vault with, or null when it can't. Only the first to ask gets it. */
export function takePasskeyKey(): PasskeyKey | null | undefined {
  const key = passkeyKey;
  passkeyKey = undefined;
  return key;
}

interface CeremonyStart {
  flow_id: string;
  public_key: { publicKey: Record<string, unknown> & { challenge: string; extensions?: object; allowCredentials?: { id: string; type: "public-key" }[] } };
}

/** What the server can't see. An iPad says that it is a Mac. */
export const device = () => ({ installed: isInstalled(), touch: matchMedia("(pointer: coarse)").matches });

/** The passkey answers a question of the server. `signal` puts the browser's window for it away. */
export async function prove<T>(path: string, signal?: AbortSignal, what?: object): Promise<T> {
  const start = await api<CeremonyStart>("POST", path + "/start", {});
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
  const answer = await api<T>("POST", path + "/finish", {
    ...what,
    flow_id: start.flow_id,
    device: device(),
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
  return answer;
}

export async function signIn(signal?: AbortSignal): Promise<void> {
  const { key, ...user } = await prove<User & { key: string }>("/api/web/session", signal);
  setSessionKey(key);
  enter(user);
}
export const CONFIRM = "/api/web/session/confirm";
/** The same browser goes on where it was. It confirms nothing else, for whoever has a copy of this login. */
export const unlock = async (signal?: AbortSignal): Promise<void> => { enter(await prove<User>(CONFIRM, signal, { only_open: true })); };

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
