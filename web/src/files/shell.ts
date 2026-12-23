import type { Terminal } from "@xterm/xterm";
import { readStorage, writeStorage } from "../lib/util";
import { fileAddress } from "./paths";

// Where the shell of a terminal is, as far as this browser can tell. Some shells say it (OSC 7),
// and many show it in the title of the window: "john@web-1: ~/src". The server may know better.

const folders = new Map<string, string>();
export const shellFolder = (session: string): string | undefined => folders.get(session);

// Which machine a terminal is at. "first": this tab has followed the session from its start, and heard of no other
// machine. "other": somebody went on to another one, for example with ssh. That is for good: the other machine can
// say anything, also that it is the first one. It has to survive a reload. Neither: the session was running already.
const MACHINES = "portal.machines";
type At = "first" | "other";
const machines = (): [session: string, at: At][] => readStorage(sessionStorage, MACHINES, []);
const placeOf = (session: string): At | undefined => machines().find(([id]) => id === session)?.[1];
function setPlace(session: string, at: At | undefined): void {
  if (placeOf(session) === at) return;
  const others = machines().filter(([id]) => id !== session).slice(-99);
  writeStorage(sessionStorage, MACHINES, at ? [...others, [session, at]] : others);
}
export const goOn = (session: string): void => setPlace(session, "other");
/** The last name that a terminal gave is one of the machine that Portal connected to. */
const home = new Set<string>();
/** Another machine than that one can be asking something. When nothing tells, nobody knows. */
export function elsewhere(session: string): boolean {
  const at = placeOf(session);
  return at === "other" || (!at && !home.has(session));
}

/** The machine and the folder in a title like that. */
export function inTitle(title: string): { name: string; folder: string } | undefined {
  const [, name, folder] = /^[^\s@:]+@([^\s@:]+): ?((?:~|\/).*)$/.exec(title) ?? [];
  return name && folder ? { name, folder: folder.trim() } : undefined;
}

/** "web-1" and "web-1.example.net" are the same machine. */
const short = (name: string): string => (/^[\d.]+$|:/.test(name) ? name : name.split(".")[0]!).toLowerCase();

export interface Follower {
  /** Somebody sent this to the terminal. */
  sent(data: string | Uint8Array): void;
  /** There was more output than this terminal gets to see. To be called before it sees the rest. */
  missed(): void;
}

/**
 * `hostname`: how Portal reaches the machine. `name`: what that calls itself, once the server has asked it. `starts`: this
 * terminal starts the session. A program that runs can have a title of its own. Then the last folder still counts.
 */
export function followShell(session: string, term: Terminal, { hostname, name, starts }: { hostname: string; name: () => string | undefined; starts: boolean }): Follower {
  if (starts) setPlace(session, "first");
  /** What the first shell says before anybody can have gone anywhere: a title can have a name of its own. */
  let alias: string | undefined, ran = false;
  const hear = (said: string, folder: string) => {
    const is = short(said);
    if (is && is !== "localhost") {
      const real = name();
      if (placeOf(session) === "first" && !ran) alias ??= is;
      if (is === alias || is === short(hostname) || (real && is === short(real))) home.add(session);
      else {
        home.delete(session);
        // A folder on another machine is none of this one.
        if (alias || real) return goOn(session);
      }
    }
    folders.set(session, folder);
  };
  term.onTitleChange((title) => { const found = inTitle(title); if (found) hear(found.name, found.folder); });
  // Others may want to know it too.
  term.parser.registerOscHandler(7, (url) => {
    const folder = fileAddress(url);
    if (folder) hear(new URL(url).hostname, folder);
    return false;
  });
  return {
    // A password comes as bytes, and answers a question.
    sent: (data) => { if (typeof data === "string" && /[\r\n]/.test(data)) ran = true; },
    missed: () => { home.delete(session); if (placeOf(session) === "first") setPlace(session, undefined); },
  };
}
