export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}

// The second half of the sign-in. Browsers send a cookie to every port of a host
// name, so another service there could read the server's cookie and use it. Page
// storage is separated by port: the server accepts the cookie only with this key.
const KEY = "portal.key";
/** Only used when the browser blocks storage. The sign-in then ends with the page. */
let kept = "";
export function sessionKey(): string {
  try { return localStorage.getItem(KEY) ?? kept; } catch { return kept; }
}
export function setSessionKey(key: string): void {
  kept = "";
  try {
    if (key) localStorage.setItem(KEY, key);
    else localStorage.removeItem(KEY);
  } catch { kept = key; }
}
/** Runs when another tab of this browser signs in or out. */
export const onKeyChange = (handler: () => void): void =>
  addEventListener("storage", (event) => { if (event.key === KEY || event.key === null) handler(); });
/** A WebSocket cannot send headers, so its key travels as a second subprotocol. */
export const socketProtocols = (): string[] => ["portal", sessionKey()].filter(Boolean);

let unauthorized: () => void = () => {};
/** Called once a request finds the browser signed out. */
export const onUnauthorized = (handler: () => void) => { unauthorized = handler; };

const UNREACHABLE = "Can't reach Portal. Check that this device is connected to Tailscale.";
const stopped = (signal?: AbortSignal): boolean => Boolean(signal?.aborted) && (signal!.reason as Error)?.name !== "TimeoutError";

export async function request(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
  const key = sessionKey();
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: { ...(key && { "x-portal-key": key }), ...(body !== undefined && { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (stopped(signal)) throw error;
    throw new ApiError(UNREACHABLE, 0);
  }
  if (response.ok) return response;
  const message = await response.json().then((json: { error?: string }) => json.error, () => undefined);
  if (response.status === 401 && !path.startsWith("/api/web/session/")) {
    // Another tab signed in again after this request left.
    if (sessionKey() && sessionKey() !== key) return request(method, path, body, signal);
    setSessionKey("");
    unauthorized();
  }
  // 502 to 504 come from a proxy in front of the server, such as Tailscale's.
  const other = [502, 503, 504].includes(response.status) ? "Portal does not answer. It may be restarting." : `Portal answered with an error (${response.status}).`;
  throw new ApiError(message ?? other, response.status);
}

export async function api<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await request(method, path, body, signal);
  try {
    return await response.json() as T;
  } catch (error) {
    if (stopped(signal)) throw error;
    // The connection broke halfway, or something else than the server answered.
    throw new ApiError(UNREACHABLE, 0);
  }
}
