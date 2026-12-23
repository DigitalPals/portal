import { api, request } from "./http";
import type { FilePlace, FolderPlace } from "./types";

// Files on the host of a running session. Everything goes over the connection of its terminal.

const address = (session: string, query: Record<string, string>): string => `/api/sessions/${session}/files?${new URLSearchParams(query)}`;

/**
 * What is at a path: a folder with everything in it, or a file. An empty path is the folder
 * of the shell. `shell` is where the browser thinks that this is, for when the server doesn't know.
 */
export const look = (session: string, path: string, { shell, signal }: { shell?: string; signal?: AbortSignal } = {}): Promise<FolderPlace | FilePlace> =>
  api("GET", address(session, { path, ...(shell && { shell }) }), undefined, signal);

export const makeFolder = (session: string, path: string): Promise<{ path: string }> => api("POST", `/api/sessions/${session}/files/folder`, { path });

/** The browser fetches the file itself. A link cannot send the session key, so its address works once and only for this browser. */
export async function download(session: string, path: string): Promise<void> {
  const { url } = await api<{ url: string }>("POST", `/api/sessions/${session}/files/download`, { path });
  // Without `download` an error would take the place of the page.
  Object.assign(document.createElement("a"), { href: url, download: "" }).click();
}

/** fetch does not say how far a body has got, and this does. */
const sending = (file: Blob, progress: (sent: number) => void): typeof fetch => (path, init) => new Promise((resolve, reject) => {
  const { method, headers, signal } = init!, xhr = new XMLHttpRequest();
  xhr.open(method!, path as string);
  for (const [name, value] of Object.entries(headers as Record<string, string>)) xhr.setRequestHeader(name, value);
  xhr.setRequestHeader("content-type", "application/octet-stream");
  xhr.upload.onprogress = (event) => progress(event.loaded);
  xhr.onload = () => resolve(new Response(xhr.responseText, { status: xhr.status }));
  xhr.onerror = () => reject(new TypeError("The connection was lost."));
  xhr.onabort = () => reject(signal?.reason);
  signal?.throwIfAborted();
  signal?.addEventListener("abort", () => xhr.abort());
  xhr.send(file);
});

export interface Sent { path: string; size: number }

/** Without `replace` a file that is there already stays, and the error has the code "exists". */
export async function upload(session: string, path: string, file: Blob, options: { replace?: boolean; signal: AbortSignal; progress: (sent: number) => void }): Promise<Sent> {
  const to = address(session, { path, ...(options.replace && { replace: "true" }) });
  const response = await request("PUT", to, undefined, options.signal, sending(file, options.progress));
  return await response.json() as Sent;
}
