import { tabName } from "../data/names";
import { changeSplit, leaveGroup, splitOf } from "../data/splits";
import { canSplit, groupOf, hostOf, mayJoin, openTab, type Tab } from "../data/tabs";
import { openFiles } from "../files/open";
import { go } from "../lib/router";
import { address } from "../lib/util";
import { terminal, type TerminalHandle } from "../terminal/registry";
import type { MenuItem } from "../ui/Menu";
import { askToEnd } from "./actions";
import { openOverlay } from "./overlays";
import { closeTabWithNotice } from "./TabBar";
import { renameTab } from "./TabRename";

const touch = matchMedia("(hover: none)");

export function duplicateTab(tab: Tab, place?: (id: string) => void): void {
  openTab({ id: crypto.randomUUID(), hostId: tab.hostId, name: hostOf(tab)?.name ?? address(tab.target), target: { ...tab.target }, keyId: tab.keyId, attach: false }, place);
}

/** Terminals beside each other. On a small screen there is no room for them. */
function splitMenu(tab: Tab): MenuItem[] {
  if (!canSplit()) return [];
  const beside = (direction: "row" | "column") => () => openOverlay({ kind: "palette", scope: { ask: "beside", tab, at: { tab: tab.id, direction } } });
  const count = groupOf(tab).length, { direction } = splitOf(tab);
  return [
    "separator",
    { label: "Open another beside it", icon: "columns", also: "split right view", disabled: !mayJoin(tab), onSelect: beside("row") },
    ...(count > 1 ? [
      ...(count < 4 ? [{ label: direction === "row" ? "Put them below each other" : "Put them beside each other", also: "split view", icon: direction === "row" ? "rows" as const : "columns" as const, onSelect: () => changeSplit(tab, { direction: direction === "row" ? "column" : "row" }) }] : []),
      { label: "Show this one alone", icon: "expand" as const, also: "split view", onSelect: () => { leaveGroup(tab.id); go({ tab: tab.id }); } },
    ] : [{ label: "Open another below it", icon: "rows" as const, also: "split down view", onSelect: beside("column") }]),
  ];
}

export function tabMenu(tab: Tab): MenuItem[] {
  return [
    { label: "New session on this host", icon: "plus", onSelect: () => duplicateTab(tab) },
    { label: "Rename", icon: "pencil", disabled: tab.status !== "connected", onSelect: () => { go({ tab: tab.id }); renameTab(tab); } },
    { label: "Reconnect", icon: "refresh", onSelect: () => terminal(tab.id)?.reconnect() },
    ...splitMenu(tab),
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
    { label: "Write a message", icon: "compose", also: "dictate text box long", disabled: tab.status === "ended", onSelect: act((handle) => handle.write()) },
    { label: "Files", icon: "folder", also: "upload download sftp scp", disabled: tab.status !== "connected", onSelect: () => openFiles(tab) },
    { label: "Paste", icon: "clipboard", onSelect: act((handle) => void handle.pasteClipboard()) },
    { label: "Clear", icon: "eraser", onSelect: act((handle) => { handle.clear(); if (!touch.matches) handle.focus(); }) },
    // Who signs in with a key already finds the others in the vault.
    ...(tab.keyId ? [] : [{ label: "Put a key on this host…", icon: "key" as const, also: "sign in without password ssh-copy-id authorized_keys", disabled: tab.status !== "connected", onSelect: () => openOverlay({ kind: "put-key", tab }) }]),
    "separator",
    ...tabMenu(tab),
  ];
}
