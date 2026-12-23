import { activeTab, canSplit, cycleTab, shownTabs, tabs } from "../data/tabs";
import { go } from "../lib/router";
import { isMac } from "../lib/util";
import { terminal } from "../terminal/registry";
import { closeOverlay, openOverlay, overlay } from "./overlays";
import { closeTabWithNotice } from "./TabBar";

// App shortcuts. While a terminal has focus, only combinations a shell never uses are
// taken: Ctrl+Shift+… (⌘ on a Mac). Browsers keep Ctrl+T, Ctrl+N and Ctrl+W for
// themselves in a normal window, so nothing here depends on those.

const mod = isMac ? "⌘" : "Ctrl+Shift+";
/** Option types characters such as @ and # on a Mac, so tabs use Control there. */
export const tabKey = isMac ? "Ctrl+" : "Alt+";
export const SHORTCUTS: { keys: string; does: string }[] = [
  { keys: `${mod}K`, does: "Find a host, session or command" },
  { keys: "/", does: "Search on the page you are on" },
  { keys: `${tabKey}1 … 9`, does: "Go to a tab" },
  { keys: "Ctrl+Shift+]  [", does: "Next or previous tab" },
  { keys: "Ctrl+Shift+E", does: "Close the tab (the session keeps running)" },
  { keys: "Ctrl+Shift+\\", does: "Another terminal beside this one" },
  { keys: "Ctrl+Shift+Arrows", does: "Go to the terminal on that side" },
  { keys: `${mod}F`, does: "Find in the terminal" },
  { keys: `${mod}C`, does: "Copy" },
  { keys: `${mod}V`, does: "Paste text, an image or a file" },
  { keys: isMac ? "⌘Enter" : "Ctrl+Shift+Enter", does: "Type the password that is offered" },
  { keys: "F11", does: "Full screen; Ctrl+W then goes to the terminal" },
  { keys: "?", does: "Show this list" },
];

const typing = (target: EventTarget | null) => target instanceof Element && target.closest("input, textarea, select, [contenteditable], .xterm") !== null;
const inTerminal = (target: EventTarget | null) => target instanceof Element && target.closest(".xterm") !== null;

function onKey(event: KeyboardEvent): void {
  const key = event.key.toLowerCase();
  const command = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  const take = (run: () => void) => { event.preventDefault(); event.stopPropagation(); run(); };
  const palette = () => (overlay()?.kind === "palette" ? closeOverlay() : openOverlay({ kind: "palette" }));

  // Ctrl+Shift+K everywhere. Firefox keeps Ctrl+Shift+P for private windows; Ctrl+K belongs to the shell.
  if (event.ctrlKey && event.shiftKey && !event.altKey && (key === "k" || key === "p")) return take(palette);
  if (command && !event.altKey && key === "k" && !event.shiftKey && (isMac || !inTerminal(event.target))) return take(palette);
  if (overlay()) return;
  if (event.key === "?" && !command && !event.altKey && !typing(event.target)) return take(() => openOverlay({ kind: "shortcuts" }));
  if (event.ctrlKey && event.shiftKey && !event.altKey) {
    if (event.code === "BracketRight") return take(() => cycleTab(1));
    if (event.code === "BracketLeft") return take(() => cycleTab(-1));
    const tab = activeTab();
    if (key === "e" && tab) return take(() => closeTabWithNotice(tab));
    if (key === "f" && tab) return take(() => terminal(tab.id)?.openSearch());
    if (event.code === "Backslash" && tab && canSplit()) return take(() => openOverlay({ kind: "palette", scope: { ask: "beside", tab, at: { tab: tab.id, direction: "row" } } }));
    const side = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" }[event.key] as "left" | undefined;
    if (side && shownTabs().length > 1) return take(() => void import("../data/splits").then(({ goBeside }) => goBeside(side)));
  }
  if (isMac && event.metaKey && !event.shiftKey && key === "f" && activeTab()) return take(() => terminal(activeTab()!.id)?.openSearch());
  if ((isMac ? event.ctrlKey && !event.altKey : event.altKey && !event.ctrlKey) && !event.metaKey && !event.shiftKey && /^Digit[1-9]$/.test(event.code)) {
    const tab = tabs[Number(event.code.slice(5)) - 1];
    if (tab) return take(() => go({ tab: tab.id }));
  }
}

export function installShortcuts(): () => void {
  addEventListener("keydown", onKey, { capture: true });
  return () => removeEventListener("keydown", onKey, { capture: true });
}
