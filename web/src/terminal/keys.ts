import type { Terminal } from "@xterm/xterm";

// Keys for the bar on phones, and the Ctrl and Alt that stay down there until the next key.

export type Modifier = "off" | "once" | "locked";
export interface Modifiers { ctrl: boolean; alt: boolean }

const CTRL: Record<string, string> = { " ": "\0", "@": "\0", "2": "\0", "[": "\x1b", "3": "\x1b", "\\": "\x1c", "4": "\x1c", "]": "\x1d", "5": "\x1d", "^": "\x1e", "6": "\x1e", "_": "\x1f", "-": "\x1f", "/": "\x1f", "7": "\x1f", "?": "\x7f", "8": "\x7f" };

/** What a terminal sends for a typed character or an arrow key with Ctrl or Alt. */
export function withModifiers(data: string, { ctrl, alt }: Modifiers): string {
  if (!ctrl && !alt) return data;
  const arrow = /^\x1b[[O]([A-DHF])$/.exec(data);
  if (arrow) return `\x1b[1;${1 + (alt ? 2 : 0) + (ctrl ? 4 : 0)}${arrow[1]}`;
  // Anything longer is a paste, a word from the suggestions or an answer to the program.
  if ([...data].length !== 1) return data;
  let key = data;
  if (ctrl) key = /[a-z]/i.test(data) ? String.fromCharCode(data.toUpperCase().charCodeAt(0) - 64) : (CTRL[data] ?? data);
  return alt ? "\x1b" + key : key;
}

export const arrow = (term: Terminal, direction: "A" | "B" | "C" | "D"): string =>
  (term.modes.applicationCursorKeysMode ? "\x1bO" : "\x1b[") + direction;
