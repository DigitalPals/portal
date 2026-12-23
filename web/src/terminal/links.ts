import type { ILink, Terminal } from "@xterm/xterm";
import { isMac } from "../lib/util";

// Web and mail addresses open on Ctrl+click (⌘ on a Mac).

const ADDRESS = /\b(?:https?:\/\/|mailto:)[^\s<>"'`\x00-\x1f\x7f]+/gi;
/** Rows looked at above and below the pointer for an address that wraps. */
const WRAP = 8;

/** Addresses in a text, without the punctuation of the sentence around them. */
export function findAddresses(text: string): { start: number; url: string }[] {
  const found: { start: number; url: string }[] = [];
  for (const match of text.matchAll(ADDRESS)) {
    let url = match[0];
    for (;;) {
      const last = url.at(-1)!;
      const open = { ")": "(", "]": "[", "}": "{" }[last];
      const count = (char: string) => url.split(char).length;
      if (/[.,;:!?*]/.test(last) || (open && count(last) > count(open))) url = url.slice(0, -1);
      else break;
    }
    if (allowed(url)) found.push({ start: match.index, url });
  }
  return found;
}

/** The address as the browser reads it: look-alike letters and characters that turn the text around show up as codes. */
export const plainAddress = (url: string): string => new URL(url).href;

/**
 * "localhost" in a terminal is the machine of that terminal, not the one with the browser. `host` is
 * how Portal reaches it. When that is Portal's own server, its name in the browser does.
 */
export function onHost(url: string, host: string): string {
  const own = /^(localhost|127\.[\d.]+|\[?::1\]?|0\.0\.0\.0|\[?::\]?)$/i, address = new URL(url);
  if (!/^https?:$/.test(address.protocol) || !(own.test(address.hostname) || address.hostname.endsWith(".localhost"))) return url;
  const name = own.test(host) ? location.hostname : host.replace(/%.*/, "");
  address.hostname = name.includes(":") && name[0] !== "[" ? `[${name}]` : name;
  return address.href;
}

/** Only these three may leave the terminal; a program chooses what an OSC 8 link points to. */
export function allowed(url: string): boolean {
  try {
    return ["http:", "https:", "mailto:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

export function openAddress(url: string): void {
  if (!allowed(url)) return;
  Object.assign(document.createElement("a"), { href: url, target: "_blank", rel: "noopener noreferrer" }).click();
}

export interface LinkEvents {
  /** The pointer is on a link, or left it. */
  hover(url: string | undefined): void;
  /** A link was clicked without the key, for example with a finger. */
  tap(url: string): void;
}

export function installLinks(term: Terminal, host: string, events: LinkEvents): void {
  const activate = (event: MouseEvent, url: string) => {
    if (event.button !== 0 || !allowed(url)) return;
    if (isMac ? event.metaKey : event.ctrlKey) openAddress(onHost(url, host));
    else events.tap(plainAddress(onHost(url, host)));
  };
  const hover = (_: MouseEvent, url: string) => events.hover(allowed(url) ? plainAddress(onHost(url, host)) : undefined);
  const leave = () => events.hover(undefined);
  term.options.linkHandler = { activate, hover, leave, allowNonHttpProtocols: true };
  term.registerLinkProvider({
    provideLinks(y, answer) {
      const buffer = term.buffer.active;
      let first = y - 1, last = y - 1;
      while (first > 0 && y - 1 - first < WRAP && buffer.getLine(first)?.isWrapped) first--;
      while (last - (y - 1) < WRAP && buffer.getLine(last + 1)?.isWrapped) last++;
      // One entry per UTF-16 unit, so wide characters before an address do not shift it.
      let text = "";
      const cells: { x: number; y: number }[] = [];
      for (let row = first; row <= last; row++) {
        const line = buffer.getLine(row);
        for (let x = 0; line && x < line.length; x++) {
          const cell = line.getCell(x)!;
          if (cell.getWidth() === 0) continue;
          const chars = cell.getChars() || " ";
          text += chars;
          for (let at = 0; at < chars.length; at++) cells.push({ x: x + 1, y: row + 1 });
        }
      }
      const links = findAddresses(text).map(({ start, url }): ILink => ({
        text: url, range: { start: cells[start]!, end: cells[start + url.length - 1]! }, activate, hover, leave,
      }));
      answer(links.length ? links : undefined);
    },
  });
}
