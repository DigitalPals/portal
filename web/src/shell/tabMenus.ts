import { tabName } from "../data/names";
import { hostOf, openTab, type Tab } from "../data/tabs";
import { go } from "../lib/router";
import { address } from "../lib/util";
import { terminal, type TerminalHandle } from "../terminal/registry";
import type { MenuItem } from "../ui/Menu";
import { askToEnd } from "./actions";
import { openOverlay } from "./overlays";
import { closeTabWithNotice } from "./TabBar";
import { renameTab } from "./TabRename";

const touch = matchMedia("(hover: none)");

function duplicateTab(tab: Tab): void {
  openTab({ id: crypto.randomUUID(), hostId: tab.hostId, name: hostOf(tab)?.name ?? address(tab.target), target: { ...tab.target }, keyId: tab.keyId, attach: false });
}

export function tabMenu(tab: Tab): MenuItem[] {
  return [
    { label: "New session on this host", icon: "plus", onSelect: () => duplicateTab(tab) },
    { label: "Rename", icon: "pencil", disabled: tab.status !== "connected", onSelect: () => { go({ tab: tab.id }); renameTab(tab); } },
    { label: "Reconnect", icon: "refresh", onSelect: () => terminal(tab.id)?.reconnect() },
    "separator",
    { label: "Close tab", icon: "x", onSelect: () => closeTabWithNotice(tab) },
    { label: "End session", icon: "stop", danger: true, disabled: tab.status === "ended", onSelect: () => askToEnd(tab.id, tabName(tab)) },
  ];
}

/** Everything the open terminal can do. Also listed in the command palette. */
export function sessionMenu(tab: Tab): MenuItem[] {
  const act = (run: (handle: TerminalHandle) => void) => () => { const handle = terminal(tab.id); if (handle) run(handle); };
  return [
    { label: "Find in terminal", icon: "search", onSelect: act((handle) => handle.openSearch()) },
    { label: "Insert a snippet", icon: "code", onSelect: () => openOverlay({ kind: "palette", scope: { ask: "insert" } }) },
    { label: "Paste", icon: "clipboard", onSelect: act((handle) => void handle.pasteClipboard()) },
    { label: "Clear", icon: "eraser", onSelect: act((handle) => { handle.clear(); if (!touch.matches) handle.focus(); }) },
    "separator",
    ...tabMenu(tab),
  ];
}
