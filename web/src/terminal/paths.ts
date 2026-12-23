import type { ILink, Terminal } from "@xterm/xterm";
import { fileAddress, visible } from "../files/paths";
import { isMac } from "../lib/util";
import { findAddresses } from "./links";
import { rowsAround } from "./rows";

// Paths in the output of a program, such as /var/log/syslog or src/main.rs:42, open on
// Ctrl+click like web addresses. The host is asked whether they exist after the click,
// never while the pointer only moves.

/** A path in quotes can hold spaces. Outside of them a backslash goes before those. */
const QUOTED = /(["'`])((?:~|\.{1,2})?\/[^"'`\n]+)\1/g;
const PLAIN = /(?:\\[ -~]|[^\s"'`<>|&;()[\]{}*?$!,=:#\\\x00-\x1f\x7f\u2500-\u257f])(?:\\[ -~]|[^\s"'`<>|&;{}*?$!,=:#\\\x00-\x1f\x7f\u2500-\u257f])*/g;
/** Behind a path: the line, and the column. Compilers write ":42:7", some others "(42,7)". */
const LINE = /^(?::\d+){1,2}|^\(\d+(?:,\s?\d+)?\)/;
/** Folders that are at the root of a system. Anything else with one slash in front can be a command, such as "/help". */
const ROOTS = /^\/(?:bin|boot|data|dev|etc|home|lib(?:32|64)?|media|mnt|nix|opt|private|proc|root|run|sbin|scratch|snap|srv|sys|tmp|usr|var|Applications|Library|Users|Volumes)$/;

export interface FoundPath { start: number; /** Behind the line number, when there is one. */ end: number; path: string }

/** Whether this can be a path. Rather too few than a line under every second word. */
function isPath(text: string): boolean {
  // Comments start with two slashes, dates and fractions have no letters, and dots stand for what was left out.
  if (/^\/\/|…|^\.{3}/.test(text) || !/\p{L}/u.test(text)) return false;
  if (/^(?:~|\.{1,2})\/./.test(text)) return true;
  const inside = text.endsWith("/"), names = text.replace(/^\/|\/+$/g, "").split("/"), first = names[0]!;
  // "main.rs" and "backup.7z", but not "HTTP/1.1".
  const named = /\.(?=\w*\p{L})\w{1,10}$/u.test(names.at(-1)!);
  if (text.startsWith("/")) return names.length > 1 || named || inside || ROOTS.test(text);
  // A dot in the first name is the one of a host: "github.com/john/portal".
  if (/[^.]\./.test(first)) return false;
  return inside ? /\w{2}/.test(first) : names.length > 1 && (named || names.length > 2);
}

/** Brackets belong to a path when both are in it, as in "app/[id]/page.tsx". This is how far it goes before one that is alone. */
function whole(text: string): number {
  const open: number[] = [];
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    if (char === "\\") at++;
    else if (char === "(" || char === "[") open.push(at);
    else if ((char === ")" || char === "]") && text[open.pop() ?? -1] !== (char === ")" ? "(" : "[")) return at;
  }
  return open[0] ?? text.length;
}

export function findPaths(text: string): FoundPath[] {
  const found: FoundPath[] = [];
  const addresses = findAddresses(text).map(({ start, url }) => [start, start + url.length] as const);
  const free = (start: number, end: number) => ![...addresses, ...found.map((item) => [item.start, item.end] as const)].some(([from, to]) => start < to && end > from);
  for (const match of text.matchAll(QUOTED)) {
    const start = match.index + 1, path = match[2]!;
    if (free(start, start + path.length)) found.push({ start, end: start + path.length, path });
  }
  PLAIN.lastIndex = 0;
  for (let match; (match = PLAIN.exec(text));) {
    const start = match.index;
    PLAIN.lastIndex = start + Math.max(1, whole(match[0]));
    // The full stop at the end of a sentence is none of the path.
    const plain = text.slice(start, PLAIN.lastIndex).replace(/(?<=[^./])\.+$/, "");
    const path = plain.replace(/\\(.)/g, "$1");
    if (!isPath(path) || !free(start, start + plain.length)) continue;
    const line = LINE.exec(text.slice(start + plain.length))?.[0] ?? "";
    found.push({ start, end: start + plain.length + line.length, path });
  }
  return found.sort((a, b) => a.start - b.start);
}

export interface PathEvents {
  /** The pointer is on a path, or left it. */
  hover(path: string | undefined): void;
  /** A path was clicked. `key`: with the key for links, so not by accident. */
  visit(path: string, key: boolean): void;
}

/** Call this after `installLinks`, whose addresses come first. */
export function installPaths(term: Terminal, events: PathEvents): void {
  const activate = (event: MouseEvent, path: string) => { if (event.button === 0) events.visit(path, isMac ? event.metaKey : event.ctrlKey); };
  const leave = () => events.hover(undefined);
  const others = term.options.linkHandler!;
  term.options.linkHandler = {
    ...others,
    activate: (event, url, range) => { const path = fileAddress(url); if (path) activate(event, path); else others.activate(event, url, range); },
    hover: (event, url, range) => { const path = fileAddress(url); if (path) events.hover(visible(path)); else others.hover?.(event, url, range); },
  };
  term.registerLinkProvider({
    provideLinks(y, answer) {
      const { text, cells } = rowsAround(term, y);
      const links = findPaths(text).map(({ start, end, path }): ILink => ({
        text: path, range: { start: cells[start]!, end: cells[end - 1]! }, activate, hover: () => events.hover(visible(path)), leave,
      }));
      answer(links.length ? links : undefined);
    },
  });
}
