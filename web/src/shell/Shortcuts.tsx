import { For, type JSX } from "solid-js";
import { isMac } from "../lib/util";
import { Dialog } from "../ui";
import "../styles/overlays.css";

// What shortcuts.ts listens for, and the terminal.
const mod = isMac ? "⌘" : "Ctrl+Shift+";
/** Option types characters such as @ and # on a Mac, so tabs use Control there. */
export const tabKey = isMac ? "Ctrl+" : "Alt+";
const SHORTCUTS: { keys: string; does: string }[] = [
  { keys: `${mod}K`, does: "Find a host, session or command" },
  { keys: "/", does: "Search on the page you are on" },
  { keys: `${tabKey}1 … 9`, does: "Go to a tab" },
  { keys: "Ctrl+Shift+]  [", does: "Next or previous tab" },
  { keys: "Ctrl+Shift+E", does: "Close the tab (the session keeps running)" },
  { keys: "Ctrl+Shift+\\", does: "Open another terminal beside this one" },
  { keys: "Ctrl+Shift+Arrows", does: "Go to the terminal on that side" },
  { keys: `${mod}F`, does: "Find in the terminal" },
  { keys: `${mod}C`, does: "Copy" },
  { keys: `${mod}V`, does: "Paste text, an image or a file" },
  { keys: isMac ? "⌘Enter" : "Ctrl+Shift+Enter", does: "Type the password that is offered" },
  { keys: "F11", does: "Full screen; Ctrl+W then goes to the terminal" },
  { keys: "?", does: "Show this list" },
];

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
