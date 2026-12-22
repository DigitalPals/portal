import type { Host, HostGroup, HubSession } from "../api/types";
import { connect } from "../data/connect";
import { duplicateHost } from "../data/hosts";
import { openSession } from "../data/names";
import { clock } from "../data/sessions";
import { sync } from "../data/sync";
import { address, ago } from "../lib/util";
import { report } from "../shell/actions";
import { openOverlay } from "../shell/overlays";
import { removeGroup, removeHost } from "../shell/remove";
import type { MenuItem } from "../ui/Menu";
import { toast } from "../ui/toast";
import { change, view } from "./Hosts";

export function hostMenu(host: Host, running: HubSession[]): MenuItem[] {
  const ssh = host.protocol === "ssh";
  return [
    { label: "Connect", icon: "terminal", disabled: !ssh, onSelect: () => connect(host) },
    ...running.slice(0, 4).map((session): MenuItem => ({ label: `Go to ${session.display_name ?? `session from ${ago(session.created_at, clock())}`}`, icon: "stack", onSelect: () => openSession(session) })),
    ...(ssh && sync.services.snippets.payload.snippets.length ? [{ label: "Connect and run…", icon: "code" as const, onSelect: () => openOverlay({ kind: "palette", scope: { ask: "snippet", host } }) }] : []),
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
