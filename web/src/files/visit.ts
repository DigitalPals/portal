import { download, look } from "../api/files";
import { ApiError } from "../api/http";
import type { FilePlace, FolderPlace } from "../api/types";
import type { Tab } from "../data/tabs";
import { errorText } from "../lib/util";
import { toast } from "../ui/toast";
import { openFiles } from "./open";
import { fileSize, isFile, visible } from "./paths";
import { shellFolder } from "./shell";

/** Start a download, and say so when it does not work. The browser shows how it goes. */
export async function startDownload(tab: Tab, path: string): Promise<void> {
  try {
    await download(tab.id, path);
  } catch (error) {
    toast(errorText(error), { kind: "error" });
  }
}

/** What is at a path that a program printed. The one of a diff starts with "a/" or "b/", which is no folder. */
async function find(tab: Tab, path: string): Promise<FolderPlace | FilePlace> {
  const shell = shellFolder(tab.id);
  try {
    return await look(tab.id, path, { shell });
  } catch (error) {
    if (/^[ab]\/./.test(path) && error instanceof ApiError && error.code === "missing") return look(tab.id, path.slice(2), { shell });
    throw error;
  }
}

/**
 * Open the folder at a path in the terminal, or offer to download the file there. `asked`: with
 * the key for links. A finger has no such key and may have meant something else, so then a
 * path that does not exist is no reason for a message.
 */
export async function visitPath(tab: Tab, path: string, asked: boolean): Promise<void> {
  try {
    const place = await find(tab, path);
    if ("file" in place) {
      const { file } = place, name = visible(file.name);
      if (!isFile(file)) toast(`${name} is not a file that can be downloaded.`);
      else toast(`${name}, ${fileSize(file.size!)}`, { action: { label: "Download", run: () => void startDownload(tab, place.path) } });
    } else if (asked) openFiles(tab, { path: place.path });
    else toast(visible(place.path), { action: { label: "Open", run: () => openFiles(tab, { path: place.path }), leads: true } });
  } catch (error) {
    const code = error instanceof ApiError ? error.code : undefined, name = visible(path);
    if (asked) toast(code === "missing" ? `There is no ${name} on this host.` : code === "folder" ? `Portal can't find ${name}, because this shell does not tell in which folder it is.` : errorText(error), { kind: "error" });
  }
}
