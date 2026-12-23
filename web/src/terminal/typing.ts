import type { Terminal } from "@xterm/xterm";
import { arrow } from "./keys";

// Keyboards on Android do not press keys. They change the text in a field, a word at a time,
// and can change it again later: a suggestion replaces a word, a swipe on the space bar moves
// the caret. xterm.js guesses from the length of the field and a timer what was typed. It sends
// a line twice when a suggestion is tapped and loses letters that come late (xtermjs/xterm.js#3600).
//
// This does not guess. The field and the line in the terminal are kept equal: after every
// change goes out what differs. Words show while they are typed, so Tab completes them too.

const RUB_OUT = "\x7f";
/** In milliseconds. Whatever follows sooner was not done by a finger. */
const AT_ONCE = 30;

/** The text of the field, and where its caret is. In characters as a shell counts them. */
export interface Line { text: string; caret: number }

/** Signs without a width belong to the one before them, such as the one that makes ❤ red. One Backspace takes both. */
const chars = (text: string): string[] => text.match(/.[\p{Mn}\p{Me}\u200c\u200d\ufe00-\ufe0f]*/gsu) ?? [];

/** What to do to one line to make another of it: walk, rub out, add, walk on. Steps to the left are negative. */
export interface Change { walk: number; removed: number; added: string; after: number }

/**
 * At the end of the line, where people nearly always are, this takes no steps: they become arrow
 * keys, which a program that only reads lines would print.
 */
export function change(from: Line, to: Line): Change {
  const before = chars(from.text), after = chars(to.text);
  let same = 0;
  while (same < before.length && same < after.length && before[same] === after[same]) same++;
  // What is equal behind both carets stays as it is.
  const behind = Math.min(before.length - from.caret, after.length - to.caret, before.length - same, after.length - same);
  let rest = 0;
  while (rest < behind && before[before.length - 1 - rest] === after[after.length - 1 - rest]) rest++;
  const removed = before.length - rest - same, added = after.slice(same, after.length - rest);
  if (!removed && !added.length) return { walk: to.caret - from.caret, removed: 0, added: "", after: 0 };
  return { walk: before.length - rest - from.caret, removed, added: added.join(""), after: to.caret - same - added.length };
}

export interface Typing {
  /** True while this sends something. Everything else that is sent changes the line behind its back. */
  readonly sending: boolean;
  /** The line is another one now: after Enter, an arrow key, a paste. The next word starts an empty field. */
  forget(): void;
  stop(): void;
}

/** Chrome's "Desktop site" and large tablets say that they are a computer with Linux. */
export const needsTyping = (): boolean => /android/i.test(navigator.userAgent) || (/linux/i.test(navigator.userAgent) && matchMedia("(pointer: coarse)").matches);

/**
 * Takes the text field of `term`, inside `host`, over from xterm.js. Keys of a real keyboard still
 * go to xterm.js. `paste` gets lines that come at once, from the keyboard's own clipboard.
 */
export function installTyping(host: HTMLElement, term: Terminal, paste: (text: string) => void): Typing {
  const listeners = new AbortController();
  // Before xterm.js, which listens on the field itself.
  const options = { signal: listeners.signal, capture: true } as const;
  const field = term.textarea!;
  let line: Line = { text: "", caret: 0 };
  let sending = false, composing = false;
  /** When something was rubbed out, and when a text came in one piece. */
  let rubbed = -Infinity, pasted = -Infinity;
  const since = (time: number) => performance.now() - time;

  const now = (): Line => ({ text: field.value, caret: chars(field.value.slice(0, field.selectionEnd)).length });
  const forget = () => {
    line = { text: "", caret: 0 };
    // The keyboard starts over too, instead of going on with half a word.
    if (field.value) field.value = "";
  };

  const send = (data: string) => {
    if (!data) return;
    sending = true;
    try { term.input(data); } finally { sending = false; }
  };
  const steps = (count: number) => arrow(term, count < 0 ? "D" : "C").repeat(Math.abs(count));

  function sync(): void {
    const next = now(), { walk, removed, added, after } = change(line, next);
    line = next;
    send(steps(walk) + RUB_OUT.repeat(removed));
    // Nobody types a text and Enter in one go.
    if (/[^\r\n][\r\n]|[\r\n]./s.test(added)) { forget(); paste(added); }
    else {
      send(added.replace(/\r?\n/g, "\r") + steps(after));
      // Some keyboards write Enter into the field.
      if (/[\r\n]/.test(added)) forget();
    }
    if (removed) rubbed = performance.now();
    // A correction rubs out first, and a word that is still being typed is a composition.
    else if (added.length > 1 && !composing && since(rubbed) > AT_ONCE) pasted = performance.now();
  }

  const own = (event: Event) => { if (event.target !== field) return false; event.stopPropagation(); return true; };
  host.addEventListener("keydown", (event) => {
    // 229: the keyboard is about to change the field. Backspace: it can, as long as there is text before the caret.
    if (event.keyCode === 229 || (event.keyCode === 8 && field.selectionEnd && !event.ctrlKey && !event.altKey && !event.metaKey)) own(event);
  }, options);
  // Chrome takes the new line at the end of a paste from the keyboard's clipboard for an Enter of its own. The text
  // has to wait for one that somebody presses, and so has a question about it, which has the focus by now.
  document.addEventListener("keydown", (event) => {
    if (event.keyCode !== 13 || since(pasted) > AT_ONCE) return;
    event.preventDefault();
    event.stopPropagation();
  }, options);
  host.addEventListener("compositionstart", (event) => { if (own(event)) composing = true; }, options);
  host.addEventListener("compositionupdate", own, options);
  host.addEventListener("compositionend", (event) => { if (own(event)) composing = false; }, options);
  host.addEventListener("input", (event) => { if (own(event)) sync(); }, options);
  // xterm.js empties the field when it loses the focus.
  host.addEventListener("focusout", (event) => { if (event.target === field) { composing = false; setTimeout(forget); } }, options);
  // A swipe on the space bar moves the caret and nothing else.
  document.addEventListener("selectionchange", () => {
    if (!composing && document.activeElement === field && field.value === line.text && field.selectionStart === field.selectionEnd) sync();
  }, { signal: listeners.signal });

  return { get sending() { return sending; }, forget, stop: () => listeners.abort() };
}
