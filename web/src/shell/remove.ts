import type { Host, HostGroup } from "../api/types";
import { deleteGroup, deleteHost, restoreHost } from "../data/hosts";
import { plain } from "../data/patch";
import { edit, sync } from "../data/sync";
import { toast } from "../ui/toast";
import { report } from "./actions";

/** Delete at once and offer to undo it, instead of asking first. */
export function removeHost(host: Host): void {
  const copy = plain(host);
  report(deleteHost(copy.id));
  toast(`Deleted ${copy.name}`, { action: { label: "Undo", run: () => report(restoreHost(copy)) } });
}

/** The hosts stay and lose their group. Undo puts them and the child groups back. */
export function removeGroup(group: HostGroup): void {
  const { hosts, groups } = sync.services.hosts.payload;
  const copy = plain(group);
  const at = groups.findIndex((item) => item.id === copy.id);
  const members = hosts.filter((host) => host.group_id === copy.id).map((host) => host.id);
  const children = groups.filter((item) => item.parent_id === copy.id).map((item) => item.id);
  report(deleteGroup(copy.id));
  toast(members.length ? `Deleted ${copy.name}. Its hosts are ungrouped now.` : `Deleted ${copy.name}`, {
    action: {
      label: "Undo",
      run: () => report(edit("hosts", (draft) => {
        if (draft.groups.some((item) => item.id === copy.id)) return;
        draft.groups.splice(at, 0, plain(copy));
        for (const item of draft.groups) if (children.includes(item.id)) item.parent_id = copy.id;
        for (const host of draft.hosts) if (members.includes(host.id) && !host.group_id) host.group_id = copy.id;
      })),
    },
  });
}
