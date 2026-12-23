import type { Terminal } from "@xterm/xterm";
import { fileAddress } from "./paths";

// Where the shell of a terminal is, as far as this browser can tell. Some shells say it (OSC 7),
// and many show it in the title of the window: "john@web-1: ~/src". The server may know better.

const folders = new Map<string, string>();

/** The folder in a title like that. */
export const folderInTitle = (title: string): string | undefined => /^[^\s@:]+@[^\s@:]+: ?((?:~|\/).*)$/.exec(title)?.[1]!.trim();

/** A program that runs can have a title of its own. Then the last folder still counts. */
export function followShell(session: string, term: Terminal): void {
  const note = (folder: string | undefined) => { if (folder) folders.set(session, folder); };
  term.onTitleChange((title) => note(folderInTitle(title)));
  // Others may want to know it too.
  term.parser.registerOscHandler(7, (url) => { note(fileAddress(url)); return false; });
}

export const shellFolder = (session: string): string | undefined => folders.get(session);
