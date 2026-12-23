import type { Host, HostGroup, Session } from "../api/types";
import { connect } from "../data/connect";
import { duplicateHost } from "../data/hosts";
import { openSession, sessionName } from "../data/names";
import { clock } from "../data/sessions";
import { sync } from "../data/sync";
import { address, ago } from "../lib/util";
import { report } from "../shell/actions";
import { openOverlay } from "../shell/overlays";
import { removeGroup, removeHost } from "../shell/remove";
import type { MenuItem } from "../ui/Menu";
import { toast } from "../ui/toast";
import { change, view } from "./Hosts";

/** The one with the latest output comes first: that is where somebody most likely left off. */
const goOn = (running: Session[]): MenuItem[] => [...running].sort((a, b) => Date.parse(b.last_output_at ?? b.created_at) - Date.parse(a.last_output_at ?? a.created_at)).slice(0, 6)
  .map((session) => ({ label: `Continue ${sessionName(session)}`, note: `Last output ${ago(session.last_output_at ?? session.created_at, clock())}`, icon: "stack", onSelect: () => openSession(session) }));

/** Opening a host whose shell is still running. */
export const chooseSession = (host: Host, running: Session[]): MenuItem[] => [
  ...goOn(running),
  "separator",
  { label: "New session", icon: "plus", onSelect: () => connect(host) },
];

export function hostMenu(host: Host, running: Session[]): MenuItem[] {
  return [
    ...goOn(running),
    { label: running.length ? "New session" : "Connect", icon: running.length ? "plus" : "terminal", onSelect: () => connect(host) },
    ...(sync.services.snippets.payload.snippets.length ? [{ label: "Connect and run…", icon: "code" as const, onSelect: () => openOverlay({ kind: "palette", scope: { ask: "snippet", host } }) }] : []),
    "separator",
    { label: "Edit", icon: "pencil", onSelect: () => openOverlay({ kind: "host", host }) },
    { label: "Duplicate", icon: "copy", onSelect: () => report(duplicateHost(host.id).then((copy) => openOverlay({ kind: "host", host: copy }))) },
    { label: "Copy address", icon: "clipboard", onSelect: () => report(navigator.clipboard.writeText(address(host)).then(() => toast(`Copied ${address(host)}`, { kind: "ok" }))) },
    "separator",
    { label: "Delete", icon: "trash", danger: true, onSelect: () => removeHost(host) },
  ];
}

export const groupMenu = (group: HostGroup): MenuItem[] => [
  { label: "New host here", icon: "plus", onSelect: () => openOverlay({ kind: "host", draft: { group_id: group.id } }) },
  { label: "Rename", icon: "pencil", onSelect: () => openOverlay({ kind: "group", group }) },
  "separator",
  { label: "Delete group", icon: "trash", danger: true, onSelect: () => removeGroup(group) },
];

export function viewMenu(): MenuItem[] {
  const { groups } = sync.services.hosts.payload;
  const anyOpen = groups.some((group) => !view().collapsed.includes(group.id));
  return [
    { label: "Sort by name", checked: view().sort === "name", onSelect: () => change({ sort: "name" }) },
    { label: "Recently used first", checked: view().sort === "recent", onSelect: () => change({ sort: "recent" }) },
    "separator",
    { label: "New group", icon: "folder", onSelect: () => openOverlay({ kind: "group" }) },
    ...(groups.length ? [{ label: anyOpen ? "Collapse all groups" : "Expand all groups", icon: anyOpen ? "chevron-right" as const : "chevron-down" as const, onSelect: () => change({ collapsed: anyOpen ? groups.map((group) => group.id) : [] }) }] : []),
  ];
}
