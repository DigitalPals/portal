import { createEffect, createRoot, createSignal } from "solid-js";
import { createStore, produce } from "solid-js/store";
import { upload } from "../api/files";
import { ApiError } from "../api/http";
import { session } from "../api/session";
import { tabName } from "../data/names";
import { tabs, type Tab } from "../data/tabs";
import { go } from "../lib/router";
import { plural } from "../lib/text";
import { setUploading } from "../lib/underway";
import { errorText } from "../lib/util";
import { closeOverlay, overlay } from "../shell/overlays";
import { terminal } from "../terminal/registry";
import { toast } from "../ui/toast";
import { canType, hostName, join, numbered, quote, visible } from "./paths";

// Uploads go on when their dialog closes. Those of one session wait for each other,
// because they share its connection with what is typed in the terminal.

export interface UploadFile {
  file: File;
  /** Take the place of the file that is there. Otherwise a name that is taken gets a number. */
  replace: boolean;
}

/** Files on their way to one folder. */
export interface Upload {
  id: number;
  tab: Tab;
  folder: string;
  files: UploadFile[];
  /** The one that is on its way now. */
  at: number;
  /** Of all files together, in bytes. */
  size: number;
  sent: number;
  /** The host has not said yet that it has all of the file. */
  saving: boolean;
}

const [uploads, setUploads] = createStore<Upload[]>([]);
export const uploadsOf = (tab: Tab): Upload[] => uploads.filter((item) => item.tab.id === tab.id);
/** The last file that arrived, for who shows its folder. */
const [arrived, setArrived] = createSignal<{ session: string; folder: string; name: string }>();
export { arrived };

let lastId = 0;
/** One for each session with uploads. */
const stops = new Map<string, AbortController>();
const change = (id: number, patch: Partial<Upload>): void => setUploads((item) => item.id === id, patch);

export function startUpload(tab: Tab, folder: string, files: UploadFile[]): void {
  if (!files.length) return;
  const size = files.reduce((sum, { file }) => sum + file.size, 0);
  setUploads(uploads.length, { id: ++lastId, tab, folder, files, at: 0, size, sent: 0, saving: false });
  if (!stops.has(tab.id)) void work(tab.id);
}

/** Stop everything that is on its way to this host, or waits for that. */
export function stopUploads(id: string): void { stops.get(id)?.abort(new DOMException("The upload was stopped.", "AbortError")); }

async function work(id: string): Promise<void> {
  const stop = new AbortController();
  stops.set(id, stop);
  try {
    for (let next; !stop.signal.aborted && (next = uploads.find((item) => item.tab.id === id));) {
      const say = await send(next, stop.signal), done = next.id;
      setUploads(produce((list) => { list.splice(list.findIndex((item) => item.id === done), 1); }));
      // Now that nothing is below the message any more, it stays where it is.
      say();
    }
  } finally {
    setUploads((list) => list.filter((item) => item.tab.id !== id));
    stops.delete(id);
  }
}

/** Send the files of one upload. What it returns says how it went. The first that fails is the last that is tried: the next would fail too. */
async function send({ id, tab, folder, files }: Upload, signal: AbortSignal): Promise<() => void> {
  const paths: string[] = [];
  let before = 0;
  for (const [at, item] of files.entries()) {
    change(id, { at, sent: before, saving: false });
    try {
      const path = await sendOne(tab.id, folder, item, signal, (sent) => change(id, { sent: before + Math.min(sent, item.file.size), saving: sent >= item.file.size }));
      paths.push(path);
      setArrived({ session: tab.id, folder, name: path.slice(path.lastIndexOf("/") + 1) });
    } catch (error) {
      return () => {
        if (paths.length) report(tab, paths);
        if (signal.aborted) return;
        const rest = files.slice(at);
        const what = visible(item.file.name) + (rest.length > 1 ? ` and ${plural(rest.length - 1, "other file")} were` : " was");
        toast(`${what} not uploaded. ${errorText(error)}`, {
          kind: "error", action: { label: "Try again", run: () => startUpload(tab, folder, rest) },
        });
      };
    }
    before += item.file.size;
  }
  return () => report(tab, paths);
}

/** Resolves with the path that the file got. */
async function sendOne(id: string, folder: string, { file, replace }: UploadFile, signal: AbortSignal, progress: (sent: number) => void): Promise<string> {
  const name = hostName(file.name);
  for (let number = 1; ; number++) {
    try {
      const to = join(folder, number > 1 ? numbered(name, number) : name);
      return (await upload(id, to, file, { replace, signal, progress })).path;
    } catch (error) {
      if (!(error instanceof ApiError && error.code === "exists") || number > 99) throw error;
    }
  }
}

function report(tab: Tab, paths: string[]): void {
  const what = paths.length > 1 ? `${plural(paths.length, "file")} are` : `${visible(paths[0]!.slice(paths[0]!.lastIndexOf("/") + 1))} is`;
  const open = tabs.some((item) => item.id === tab.id);
  toast(`${what} on ${tabName(tab)}.`, { kind: "ok", ...(open && { action: { label: paths.length > 1 ? "Insert their paths" : "Insert its path", run: () => typePaths(tab, paths), leads: true } }) });
}

/** Put paths where somebody is writing, ready for the words around them. */
export function typePaths(tab: Tab, paths: string[]): void {
  if (!paths.every(canType)) return toast("This name has characters that can't be typed.", { kind: "error" });
  // The list of files would lie over it.
  if (overlay()?.kind === "files") closeOverlay();
  go({ tab: tab.id });
  terminal(tab.id)?.put(paths.map(quote).join(" ") + " ");
}

const leave = (event: BeforeUnloadEvent): void => event.preventDefault();
createRoot(() => {
  // Leaving the page would stop them.
  createEffect(() => (uploads.length ? addEventListener : removeEventListener)("beforeunload", leave));
  createEffect(() => { setUploading(uploads.reduce((sum, { files, at }) => sum + files.length - at, 0)); });
  createEffect(() => { if (session().state === "signed-out") for (const id of [...stops.keys()]) stopUploads(id); });
});
