import { createEffect, createMemo, createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import type { Terminal } from "@xterm/xterm";
import { prefs, setPref } from "../data/prefs";
import { Icon, type IconName } from "../ui/Icon";
import { arrow, functionKey, type Modifier } from "./keys";

type Name = "ctrl" | "alt";
/** `repeat`: goes on while the finger stays on it. `sign`: a part of a text, not a key for the program. */
interface Key { label?: string; icon?: IconName; name?: string; data?: () => string; repeat?: boolean; sign?: boolean; modifier?: Name; press?: () => void; pressed?: boolean }

const plain = (label: string, data: string, name?: string, repeat?: boolean): Key => ({ label, name, data: () => data, repeat });
const symbol = (char: string): Key => ({ ...plain(char, char), sign: true });

/**
 * The keys that a phone keyboard lacks or hides. The first row is always there and fits the
 * narrowest phone; the others open below it and stay as they were left, except next to the text
 * box: with the phone's own keyboard they would leave no terminal to read. Pressing a key keeps
 * the keyboard open.
 */
export function KeyBar(props: {
  term: Terminal;
  ctrl: Modifier; alt: Modifier;
  onModifier: (key: Name, value: Modifier) => void;
  send: (data: string) => void;
  /** A sign goes into the text box when that is open. */
  sign: (sign: string) => void;
  paste: () => void;
  files: () => void;
  /** The text box above the keys. */
  writing: boolean;
  onWrite: () => void;
}): JSX.Element {
  const cursor = (name: string, direction: Parameters<typeof arrow>[1], label: { label: string } | { icon: IconName }): Key => ({ ...label, name, data: () => arrow(props.term, direction), repeat: direction !== "H" && direction !== "F" });
  /** More keys while the text box is open, for this time only. */
  const [also, setAlso] = createSignal(false);
  createEffect(() => { if (!props.writing) setAlso(false); });
  const more = () => (props.writing ? also() : prefs.moreKeys === true);
  const rows = createMemo((): Key[][] => [
    [
      plain("esc", "\x1b", "Escape"), plain("tab", "\t", "Tab"), { label: "ctrl", modifier: "ctrl" },
      // Not every font has all four, and they have to look alike.
      cursor("Left", "D", { icon: "arrow-left" }), cursor("Down", "B", { icon: "arrow-down" }), cursor("Up", "A", { icon: "arrow-up" }), cursor("Right", "C", { icon: "arrow-right" }),
      { icon: "compose", name: "Write a message", press: () => props.onWrite(), pressed: props.writing },
      { icon: "keyboard", name: more() ? "Fewer keys" : "More keys", press: () => (props.writing ? setAlso(!also()) : setPref("moreKeys", !prefs.moreKeys)), pressed: more() },
    ],
    ...(more() ? [
      [
        plain("⇧tab", "\x1b[Z", "Shift Tab"), { label: "alt", modifier: "alt" as const }, plain("^C", "\x03", "Control C"),
        cursor("Home", "H", { label: "home" }), cursor("End", "F", { label: "end" }), plain("pgup", "\x1b[5~", "Page Up", true), plain("pgdn", "\x1b[6~", "Page Down", true),
        { icon: "clipboard" as const, name: "Paste", press: () => props.paste() }, { icon: "folder" as const, name: "Files", press: () => props.files() },
      ],
      ["|", "/", "~", "-", "_", "*", "$", ">", "`"].map(symbol),
      [
        ...["\\", "{", "}", "[", "]", "<", "&", ";", "'", "\""].map(symbol), plain("del", "\x1b[3~", "Delete", true), plain("ins", "\x1b[2~", "Insert"),
        ...Array.from({ length: 12 }, (_, at) => plain(`F${at + 1}`, functionKey(at + 1))),
      ],
    ] : []),
  ]);

  // A key counts when it is let go, so that a swipe along a row types nothing.
  let again: ReturnType<typeof setTimeout> | undefined, repeated = false;
  const stop = () => clearTimeout(again);
  const hold = (data: () => string) => {
    const next = () => { repeated = true; props.send(data()); again = setTimeout(next, 55); };
    again = setTimeout(next, 380);
  };
  onCleanup(stop);
  // Tap: for one key. Tap again: until tapped once more.
  const NEXT: Record<Modifier, Modifier> = { off: "once", once: "locked", locked: "off" };
  const Button = ({ label, icon, name, data, repeat, sign, modifier, press, pressed }: Key): JSX.Element => {
    const state = () => (modifier ? props[modifier] : pressed ? "once" : undefined);
    const tap = () => {
      if (modifier) props.onModifier(modifier, NEXT[props[modifier]]);
      else if (press) press();
      else if (sign) props.sign(data!());
      else if (!repeated) props.send(data!());
    };
    return (
      <button type="button" aria-label={name} data-long={label && /[mgp⇧]/.test(label) && label.length > 3 ? "" : undefined} data-state={state()} aria-pressed={modifier ? state() !== "off" : pressed}
        onPointerDown={() => { repeated = false; if (repeat) hold(data!); }} onPointerUp={stop} onPointerCancel={stop} onPointerLeave={stop} onClick={tap}>
        <Show when={icon} fallback={label}>{(shape) => <Icon name={shape()} size={18} />}</Show>
      </button>
    );
  };
  return (
    // Without this the button takes the focus and the keyboard closes.
    <div class="term-keys" role="toolbar" aria-label="Extra keys" on:mousedown={(event: MouseEvent) => event.preventDefault()}>
      <For each={rows()}>{(row) => <div class="term-key-row"><For each={row}>{(key) => <Button {...key} />}</For></div>}</For>
    </div>
  );
}
