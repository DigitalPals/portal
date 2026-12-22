import { For, onCleanup, type JSX } from "solid-js";
import type { Terminal } from "@xterm/xterm";
import { Icon } from "../ui/Icon";
import { arrow, type Modifier } from "./keys";

/** The keys a phone keyboard lacks. Pressing one keeps the keyboard open. */
export function KeyBar(props: {
  term: Terminal;
  ctrl: Modifier; alt: Modifier;
  onModifier: (key: "ctrl" | "alt", value: Modifier) => void;
  send: (data: string) => void;
  paste: () => void;
}): JSX.Element {
  // A key counts when it is let go, so that a swipe along the bar types nothing.
  let repeat: ReturnType<typeof setTimeout> | undefined, repeated = false;
  const stop = () => clearTimeout(repeat);
  const hold = (data: () => string) => {
    const again = () => { repeated = true; props.send(data()); repeat = setTimeout(again, 55); };
    repeated = false;
    repeat = setTimeout(again, 380);
  };
  onCleanup(stop);
  // Tap: for one key. Tap again: until tapped once more.
  const next: Record<Modifier, Modifier> = { off: "once", once: "locked", locked: "off" };
  const Key = (key: { label: string; name?: string; data: string }) => (
    <button type="button" aria-label={key.name} onClick={() => props.send(key.data)}>{key.label}</button>
  );
  const Arrow = (key: { label: string; name: string; direction: "A" | "B" | "C" | "D" }) => {
    const data = () => arrow(props.term, key.direction);
    return (
      <button type="button" aria-label={key.name} onPointerDown={() => hold(data)} onPointerUp={stop} onPointerCancel={stop} onPointerLeave={stop}
        onClick={() => { if (!repeated) props.send(data()); repeated = false; }}>{key.label}</button>
    );
  };
  return (
    // Without this the button takes the focus and the keyboard closes.
    <div class="term-keys" role="toolbar" aria-label="Extra keys" on:mousedown={(event: MouseEvent) => event.preventDefault()}>
      <Key label="esc" name="Escape" data={"\x1b"} />
      <Key label="tab" name="Tab" data={"\t"} />
      <For each={["ctrl", "alt"] as const}>
        {(key) => <button type="button" aria-pressed={props[key] !== "off"} data-state={props[key]} onClick={() => props.onModifier(key, next[props[key]])}>{key}</button>}
      </For>
      <Arrow label="←" name="Left" direction="D" />
      <Arrow label="↓" name="Down" direction="B" />
      <Arrow label="↑" name="Up" direction="A" />
      <Arrow label="→" name="Right" direction="C" />
      <button type="button" aria-label="Paste" onClick={() => props.paste()}><Icon name="clipboard" size={17} /></button>
      <For each={["|", "/", "~", "-"]}>{(char) => <Key label={char} data={char} />}</For>
    </div>
  );
}
