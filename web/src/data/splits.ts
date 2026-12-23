import { batch } from "solid-js";
import { createStore } from "solid-js/store";
import { currentTab, go } from "../lib/router";
import { boxes, clamp, EVEN, MOST, neighbour, type Direction, type Side, type Split } from "../lib/split";
import { readStorage, writeStorage } from "../lib/util";
import { activeTab, arrange, canSplit, groupOf, shownTabs, tabs, type Tab } from "./tabs";

// Terminals beside each other: tabs with the same group. How they lie belongs to this
// browser tab, like the tabs themselves.

const KEY = "portal.splits";
const [splits, setSplits] = createStore<Record<string, Split>>(readStorage(sessionStorage, KEY, {}));
const save = () => writeStorage(sessionStorage, KEY, Object.fromEntries(Object.entries(splits).filter(([id]) => tabs.some((tab) => tab.group === id))));

/** Where a terminal goes: beside this tab. */
export interface Beside { tab: string; direction: Direction; before?: boolean }

export const splitOf = (tab: Tab | undefined): Split => (tab?.group && splits[tab.group]) || EVEN;
export const mayJoin = (tab: Tab | undefined): boolean => canSplit() && tab !== undefined && groupOf(tab).length < MOST;

/** Put a tab on screen beside another one. It leaves the group that it was in, or gets another place in it. */
export function joinTab(id: string, { tab: other, direction, before }: Beside): void {
  const own = tabs.find((tab) => tab.id === id), to = tabs.find((tab) => tab.id === other);
  if (!own || !to || own === to) return;
  const moves = own.group !== undefined && own.group === to.group;
  if (!moves && groupOf(to).length >= MOST) return;
  batch(() => {
    const group = to.group ?? crypto.randomUUID();
    if (!to.group) setSplits(group, { ...EVEN, direction });
    // Two that change places can also lie the other way around.
    else if (moves && groupOf(to).length === 2) setSplits(group, "direction", direction);
    arrange((list) => {
      const [tab] = list.splice(list.findIndex((item) => item.id === id), 1) as [Tab];
      const at = list.findIndex((item) => item.id === other);
      list[at]!.group = tab.group = group;
      list.splice(before ? at : at + 1, 0, tab);
    });
  });
  save();
}

/** Take a tab off the screen of the others. It stays open, behind them. */
export function leaveGroup(id: string): void {
  arrange((list) => {
    const at = list.findIndex((item) => item.id === id), group = list[at]?.group;
    if (!group) return;
    const last = list.findLastIndex((item) => item.group === group);
    const [tab] = list.splice(at, 1) as [Tab];
    delete tab.group;
    list.splice(last, 0, tab);
  });
  save();
}

/** Go to the terminal on that side of the one in use. */
export function goBeside(side: Side): void {
  const shown = shownTabs(), next = neighbour(boxes(shown.length, splitOf(activeTab())), shown.indexOf(currentTab()!), side);
  if (next !== undefined) go({ tab: shown[next]! }, true);
}

/** Drag a line, or lie the terminals the other way around. */
export function changeSplit(tab: Tab, patch: Partial<Split>): void {
  if (!tab.group) return;
  const next = { ...splitOf(tab), ...patch };
  setSplits(tab.group, { ...next, x: clamp(next.x), y: clamp(next.y) });
  save();
}
