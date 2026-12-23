import { batch, createMemo, createRoot, createSignal } from "solid-js";
import { createStore, produce } from "solid-js/store";
import type { Host, Session } from "../api/types";
import { currentTab, go } from "../lib/router";
import { readStorage, writeStorage } from "../lib/util";
import { sync } from "./sync";

// One tab is one session. Closing a tab only detaches: the shell keeps running
// on the server. Tabs survive a reload of this browser tab.

export type TabStatus = "connecting" | "verify" | "connected" | "reconnecting" | "ended" | "failed";

export interface Target { hostname: string; port: number; username: string }

export interface Tab {
  /** The server session id. */
  id: string;
  hostId?: string;
  name: string;
  /** The user chose the name, so it stays when a program sets a title. */
  named?: boolean;
  /** Window title set by the program in the terminal. */
  title?: string;
  target: Target;
  /** Vault key to sign in with when the session starts. */
  keyId?: string;
  /** Tabs with the same group are on screen together. They stand next to each other in the list. */
  group?: string;
  /** The session exists on the server: load its output, then attach. */
  attach: boolean;
  /** A start request may have reached the server, so it is asked before another one goes out. */
  begun?: boolean;
  /** Typed once, after the shell is up. Never stored. */
  run?: string;
  status: TabStatus;
  error?: string;
  /** Output arrived while another tab was in front. */
  unseen?: boolean;
}

const KEY = "portal.tabs";
type Saved = Pick<Tab, "id" | "hostId" | "name" | "named" | "target" | "keyId" | "group">;
const [tabs, setTabs] = createStore<Tab[]>(
  readStorage<Saved[]>(sessionStorage, KEY, []).map((tab) => ({ ...tab, attach: true, status: "connecting" })),
);
export { tabs };

// A tab that never got a session has nothing to come back to.
const save = () => writeStorage(sessionStorage, KEY, tabs.filter((tab) => tab.status !== "failed" || tab.attach)
  .map(({ id, hostId, name, named, target, keyId, group }): Saved => ({ id, hostId, name, named, target, keyId, group })));

export const activeTab = createRoot(() => createMemo(() => tabs.find((tab) => tab.id === currentTab())));
/** The open tabs, last used first. Those not seen yet follow, newest first. */
export const tabsByUse = createRoot(() => {
  const seen = createMemo<string[]>((list) => { const id = currentTab(); return id ? [id, ...list.filter((item) => item !== id)] : list; }, []);
  const age = (tab: Tab, at: number) => { const found = seen().indexOf(tab.id); return found < 0 ? seen().length + tabs.length - at : found; };
  return createMemo(() => tabs.map((tab, at) => ({ tab, age: age(tab, at) })).sort((a, b) => a.age - b.age).map(({ tab }) => tab));
});
/** For actions on pages that need a terminal. */
export const recentTab = (): Tab | undefined => tabsByUse()[0];
export const hostOf = (tab: Tab): Host | undefined => sync.services.hosts.payload.hosts.find((host) => host.id === tab.hostId);

export function updateTab(id: string, patch: Partial<Tab>): void {
  // Once connected the server has the session. Starting it again would wipe its output or run a second shell.
  setTabs((tab) => tab.id === id, patch.status === "connected" ? { ...patch, attach: true } : patch);
  if ("status" in patch || "name" in patch || "attach" in patch) save();
}

/** `place` gives the tab its place before it shows, for example beside another one. */
export function openTab(tab: Omit<Tab, "status">, place?: (id: string) => void): void {
  batch(() => {
    if (!tabs.some((open) => open.id === tab.id)) setTabs(tabs.length, { ...tab, status: "connecting" });
    place?.(tab.id);
    save();
    go({ tab: tab.id });
  });
}

export const sessionTarget = (session: Session): Target => ({ hostname: session.target_host, port: session.target_port, username: session.target_user });
/** The saved host with the same address as the session, when there is one. */
export const sessionHost = (session: Session): Host | undefined => sync.services.hosts.payload.hosts.find((host) =>
  host.hostname === session.target_host && host.port === session.target_port && host.username === session.target_user);
/** Change the order of the tabs or what belongs together. A group of one is none. */
export function arrange(change: (list: Tab[]) => void): void {
  setTabs(produce((list) => {
    change(list);
    for (const tab of list) if (tab.group && !list.some((other) => other !== tab && other.group === tab.group)) delete tab.group;
  }));
  save();
}

/** Close the tab and leave the session running on the server. */
export function closeTab(id: string): void {
  const at = tabs.findIndex((tab) => tab.id === id);
  if (at < 0) return;
  const { group } = tabs[at]!, near = [tabs[at + 1], tabs[at - 1]];
  // What was on screen with it stays on screen.
  const next = near.find((tab) => group && tab?.group === group) ?? near.find(Boolean);
  const wasActive = currentTab() === id;
  batch(() => {
    arrange((list) => { list.splice(at, 1); });
    if (wasActive) go(next ? { tab: next.id } : { page: "hosts" }, true);
  });
}

export function moveTab(id: string, to: number): void {
  arrange((list) => {
    const from = list.findIndex((tab) => tab.id === id);
    if (from < 0) return;
    const [tab] = list.splice(from, 1) as [Tab];
    const before = list[to - 1]?.group, after = list[to]?.group;
    // Away from its group it leaves it. Between two that belong together it goes behind them.
    if (tab.group !== before && tab.group !== after) delete tab.group;
    list.splice(before && before === after && before !== tab.group ? list.findLastIndex((item) => item.group === before) + 1 : to, 0, tab);
  });
}

export function cycleTab(step: 1 | -1): void {
  if (!tabs.length) return;
  const at = tabs.findIndex((tab) => tab.id === currentTab());
  go({ tab: tabs[(at + step + tabs.length) % tabs.length]!.id });
}

// On a small screen terminals beside each other would be too narrow to read: only the one in use shows.
const roomy = matchMedia("(min-width: 900px)");
const [canSplit, setCanSplit] = createSignal(roomy.matches);
roomy.addEventListener("change", () => setCanSplit(roomy.matches));
export { canSplit };

export const groupOf = (tab: Tab | undefined): Tab[] => (tab?.group ? tabs.filter((item) => item.group === tab.group) : tab ? [tab] : []);
/** Terminals beside each other. More would be too small to work in. */
export const MOST = 4;
/** Another terminal fits beside this one. */
export const mayJoin = (tab: Tab | undefined): boolean => canSplit() && tab !== undefined && groupOf(tab).length < MOST;
/** The terminals on screen, in the order of their places. */
export const shownTabs = createRoot(() => createMemo(() => { const tab = activeTab(); return (canSplit() || !tab ? groupOf(tab) : [tab]).map(({ id }) => id); }));
