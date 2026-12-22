import type { Host, HostGroup } from "../api/types";
import { rank, words, type Field } from "./match";
import { byName } from "./text";
import { address } from "./util";

// Grouping, sorting, filtering and arrow keys for the hosts page. No DOM, no state.

export interface Section {
  /** Group id, or "" for hosts without a group. */
  id: string;
  group?: HostGroup;
  /** The groups around this one, outermost first. */
  parents: HostGroup[];
  hosts: Host[];
  /** Their ids as plain strings: reading 500 of them from the store costs milliseconds. */
  ids: string[];
  /** Hosts in this group and the groups inside it. */
  total: number;
}

export type Sort = "name" | "recent";
export type LastUsed = (host: Host) => string | undefined;

// Comparing names the way people do ("web-2" before "web-10") is slow. The order of
// all names is worked out once, and again only when a new name turns up.
const order = new Map<string, number>();
function nameOrder(hosts: Host[]): Map<string, number> {
  const names = new Set(hosts.map((host) => host.name));
  for (const name of names) {
    if (order.has(name)) continue;
    order.clear();
    [...names].map((item) => ({ name: item })).sort(byName).forEach((item, at) => order.set(item.name, at));
    break;
  }
  return order;
}

/** A sorted copy. Hosts that were never used follow by name. */
export function sortHosts(hosts: Host[], sort: Sort, used: LastUsed): Host[] {
  const names = nameOrder(hosts);
  return hosts
    .map((host) => ({ host, name: names.get(host.name)!, time: sort === "recent" ? Date.parse(used(host) ?? "") || 0 : 0 }))
    .sort((a, b) => b.time - a.time || a.name - b.name)
    .map(({ host }) => host);
}

/** Groups in the desktop's order with child groups after their parent, then hosts without a group. */
export function sections(hosts: Host[], groups: HostGroup[], sort: Sort, used: LastUsed): Section[] {
  const known = new Set(groups.map((group) => group.id));
  const members = new Map<string, Host[]>();
  for (const host of sortHosts(hosts, sort, used)) {
    const id = host.group_id && known.has(host.group_id) ? host.group_id : "";
    members.get(id)?.push(host) ?? members.set(id, [host]);
  }
  const children = new Map<string, HostGroup[]>();
  for (const group of groups) {
    const parent = group.parent_id && group.parent_id !== group.id && known.has(group.parent_id) ? group.parent_id : "";
    children.get(parent)?.push(group) ?? children.set(parent, [group]);
  }
  const section = (id: string, parents: HostGroup[], group?: HostGroup): Section => {
    const own = members.get(id) ?? [];
    return { id, group, parents, hosts: own, ids: own.map((host) => host.id), total: own.length };
  };
  const out: Section[] = [];
  const seen = new Set<string>();
  const add = (group: HostGroup, parents: HostGroup[]): number => {
    if (seen.has(group.id)) return 0;
    seen.add(group.id);
    const own = section(group.id, parents, group);
    out.push(own);
    for (const child of children.get(group.id) ?? []) own.total += add(child, [...parents, group]);
    return own.total;
  };
  for (const group of children.get("") ?? []) add(group, []);
  // Groups that contain each other hang under no root: show them flat.
  for (const group of groups) add(group, []);
  if (members.has("")) out.push(section("", []));
  return out;
}

/** What the filter looks at, best field first. */
export const hostFields = (host: Host, group?: string, os?: string): Field[] => [
  { text: host.name, weight: 1 },
  { text: host.hostname, weight: 0.8 },
  { text: address(host), weight: 0.78 },
  { text: host.tags.join(" "), weight: 0.6 },
  { text: group, weight: 0.5 },
  { text: os, weight: 0.5 },
];

export type HostIndex = [id: string, fields: Field[]][];
/** Everything the filter reads, collected once, so that a keystroke only compares strings. */
export const indexHosts = (all: Section[], osName: (host: Host) => string | undefined): HostIndex => all.flatMap(({ hosts, group, parents }) => {
  const path = group && [...parents, group].map((item) => item.name).join(" ");
  return hosts.map((host): HostIndex[number] => [host.id, hostFields(host, path, osName(host))]);
});

/** Score per matching host id, or undefined when there is nothing to filter. */
export function filterHosts(query: string, index: HostIndex): Map<string, number> | undefined {
  const parts = words(query);
  if (!parts.length) return undefined;
  const scores = new Map<string, number>();
  for (const [id, fields] of index) {
    const found = rank(parts, fields);
    if (found) scores.set(id, found.score);
  }
  return scores;
}

/** The host Enter connects to: the highest score, then the one used last. */
export function bestHost(scores: Map<string, number>, all: Section[], used: LastUsed): Host | undefined {
  const ties: Host[] = [];
  let top = 0;
  for (const { hosts, ids } of all) {
    ids.forEach((id, at) => {
      const score = scores.get(id) ?? -1;
      if (score < top) return;
      if (score > top) ties.length = 0;
      ties.push(hosts[at]!);
      top = score;
    });
  }
  return sortHosts(ties, "recent", used)[0];
}

export type Arrow = "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight" | "Home" | "End";

/** Move through rows of cards that restart in every section. "above" is past the first row. */
export function step(lists: string[][], from: string, key: Arrow, columns: number): string | "above" | undefined {
  const rows = lists.filter((list) => list.length > 0);
  const flat = rows.flat();
  if (key === "Home") return flat[0];
  if (key === "End") return flat.at(-1);
  if (key === "ArrowLeft" || key === "ArrowRight") return flat[flat.indexOf(from) + (key === "ArrowLeft" ? -1 : 1)];
  const at = rows.findIndex((list) => list.includes(from));
  if (at < 0) return flat[0];
  const list = rows[at]!;
  const index = list.indexOf(from);
  const column = index % columns;
  if (key === "ArrowDown") {
    if (index + columns < list.length) return list[index + columns];
    // The last row can be shorter than this one.
    if (Math.floor(index / columns) < Math.floor((list.length - 1) / columns)) return list.at(-1);
    const next = rows[at + 1];
    return next?.[Math.min(column, next.length - 1)];
  }
  if (index >= columns) return list[index - columns];
  const previous = rows[at - 1];
  if (!previous) return "above";
  const lastRow = Math.floor((previous.length - 1) / columns) * columns;
  return previous[Math.min(lastRow + column, previous.length - 1)];
}
