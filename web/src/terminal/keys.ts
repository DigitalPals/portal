import type { Terminal } from "@xterm/xterm";

// Keys for the bar on phones, and the Ctrl and Alt that stay down there until the next key.

export type Modifier = "off" | "once" | "locked";
export interface Modifiers { ctrl: boolean; alt: boolean }

const CTRL: Record<string, string> = { " ": "\0", "@": "\0", "2": "\0", "[": "\x1b", "3": "\x1b", "\\": "\x1c", "4": "\x1c", "]": "\x1d", "5": "\x1d", "^": "\x1e", "6": "\x1e", "_": "\x1f", "-": "\x1f", "/": "\x1f", "7": "\x1f", "?": "\x7f", "8": "\x7f" };

/** What a terminal sends for a typed character or a key such as an arrow or F5 with Ctrl or Alt. */
export function withModifiers(data: string, { ctrl, alt }: Modifiers): string {
  if (!ctrl && !alt) return data;
  const held = 1 + (alt ? 2 : 0) + (ctrl ? 4 : 0);
  const letter = /^\x1b[[O]([A-DHFP-S])$/.exec(data);
  if (letter) return `\x1b[1;${held}${letter[1]}`;
  const number = /^\x1b\[(\d+)~$/.exec(data);
  if (number) return `\x1b[${number[1]};${held}~`;
  // Anything longer is a paste, a word from the suggestions or an answer to the program.
  if ([...data].length !== 1) return data;
  let key = data;
  if (ctrl) key = /[a-z]/i.test(data) ? String.fromCharCode(data.toUpperCase().charCodeAt(0) - 64) : (CTRL[data] ?? data);
  return alt ? "\x1b" + key : key;
}

/** The arrows, Home (H) and End (F). A program can ask for another form of these. */
export const arrow = (term: Terminal, direction: "A" | "B" | "C" | "D" | "H" | "F"): string =>
  (term.modes.applicationCursorKeysMode ? "\x1bO" : "\x1b[") + direction;

/** F1 to F12. */
export const functionKey = (n: number): string => (n < 5 ? `\x1bO${"PQRS"[n - 1]}` : `\x1b[${[15, 17, 18, 19, 20, 21, 23, 24][n - 5]}~`);

/**
 * Shift+Enter starts a new line in coding agents and in fish, when they get it in a form of its
 * own. Programs ask for that form in one of two ways. Claude Code does not ask, but it says who
 * it is and takes Escape with Enter. Anything else gets the plain Enter that it knows: to bash
 * the other forms are nonsense, or a switch to vi keys.
 */
export function longKeys(term: Terminal): { shiftEnter(): string | undefined } {
  let kitty: number[] = [], other = 0, agent = false;
  const { parser } = term;
  const first = (params: (number | number[])[], fallback: number) => (typeof params[0] === "number" ? params[0] : fallback);
  const forget = () => { kitty = []; other = 0; agent = false; return false; };
  // The kitty keyboard protocol: programs stack what they want and take it away when they leave.
  parser.registerCsiHandler({ prefix: ">", final: "u" }, (params) => { kitty = [...kitty, first(params, 0)].slice(-16); return true; });
  parser.registerCsiHandler({ prefix: "<", final: "u" }, (params) => { kitty = kitty.slice(0, Math.max(0, kitty.length - Math.max(1, first(params, 1)))); return true; });
  parser.registerCsiHandler({ prefix: "=", final: "u" }, (params) => {
    const flags = first(params, 0), how = params[1], now = kitty.at(-1) ?? 0;
    kitty = [...kitty.slice(0, -1), how === 2 ? now | flags : how === 3 ? now & ~flags : flags];
    return true;
  });
  // XTMODKEYS, where 4 stands for "other keys".
  parser.registerCsiHandler({ prefix: ">", final: "m" }, (params) => {
    if (first(params, 4) === 4) other = typeof params[1] === "number" ? params[1] : 0;
    return true;
  });
  // The Program Status Protocol. A prompt of the shell means that the program has left.
  parser.registerOscHandler(7501, (data) => {
    if (/(^|:)state=clear/.test(data)) { if (!/(^|:)id=/.test(data)) agent = false; }
    else if (/(^|:)app=./.test(data)) agent = true;
    return false;
  });
  parser.registerOscHandler(133, (data) => { if (data[0] === "A") agent = false; return false; });
  // A full or soft reset, for example after a crash.
  parser.registerEscHandler({ final: "c" }, forget);
  parser.registerCsiHandler({ intermediates: "!", final: "p" }, forget);
  return { shiftEnter: () => ((kitty.at(-1) ?? 0) & 1 ? "\x1b[13;2u" : other ? "\x1b[27;2;13~" : agent ? "\x1b\r" : undefined) };
}
