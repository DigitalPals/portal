import { For, type JSX } from "solid-js";
import { isMac } from "../lib/util";
import { Dialog } from "../ui";
import { SHORTCUTS } from "./shortcuts";
import "../styles/overlays.css";

/** "Ctrl+Shift+P" as three key caps. A lone "+" or a Mac symbol stays whole. */
const caps = (keys: string): string[] => (isMac && keys.startsWith("⌘") ? ["⌘", keys.slice(1)] : keys.split("+"));

export const ShortcutList = (): JSX.Element => (
  <dl class="shortcuts">
    <For each={SHORTCUTS}>
      {(item) => <div><dt>{item.does}</dt><dd><For each={caps(item.keys)}>{(cap) => <kbd>{cap}</kbd>}</For></dd></div>}
    </For>
  </dl>
);

export const Shortcuts = (props: { onClose: () => void }): JSX.Element => (
  <Dialog title="Keyboard shortcuts" width={460} onClose={props.onClose}><ShortcutList /></Dialog>
);
