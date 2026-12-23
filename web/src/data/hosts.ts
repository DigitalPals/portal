import { createStore, reconcile } from "solid-js/store";
import { api } from "../api/http";
import type { Host, HostFact, HostGroup } from "../api/types";
import { address, now, readStorage, writeStorage } from "../lib/util";
import { detectOs } from "../ui/detectOs";
import { onLive } from "./live";
import { applyChanges, plain, same } from "./patch";
import { edit, sync } from "./sync";

export const findHost = (id: string | undefined): Host | undefined =>
  sync.services.hosts.payload.hosts.find((host) => host.id === id);
export const findGroup = (id: string | undefined): HostGroup | undefined =>
  sync.services.hosts.payload.groups.find((group) => group.id === id);

/** A draft with every field a host has. Not saved until `saveHost`. */
export function newHost(init: Partial<Host> = {}): Host {
  const at = now();
  return {
    id: crypto.randomUUID(), name: "", hostname: "", port: 22, username: "", auth: { type: "agent" },
    tags: [], created_at: at, updated_at: at, ...plain(init),
  };
}

function tidy(host: Host): Host {
  host.name = host.name.trim();
  host.hostname = host.hostname.trim();
  host.username = host.username.trim();
  host.port = Number(host.port);
  host.tags = host.tags.map((tag) => tag.trim()).filter(Boolean);
  host.notes = host.notes?.trim();
  for (const key of ["notes", "group_id"] as const) if (!host[key]) delete host[key];
  return plain(host);
}

/**
 * Add a host or save changes to one. Pass the host as it was when editing began
 * as `base`: only what the user changed is written, so a change made on another
 * device in the meantime survives.
 */
export function saveHost(draft: Host, base: Host | undefined = findHost(draft.id)): Promise<void> {
  const next = tidy(plain(draft));
  const before = base && plain(base);
  if (before && same({ ...before, updated_at: "" }, { ...next, updated_at: "" })) return Promise.resolve();
  next.updated_at = before ? now() : next.created_at;
  return edit("hosts", ({ hosts }) => {
    const found = hosts.find((host) => host.id === next.id);
    if (found) applyChanges(found, before ?? {}, next);
    else if (before) throw new Error(`${before.name} was deleted on another device.`);
    else hosts.push(plain(next));
  });
}

/** Where deleted items stood, so undo puts them back in place. */
const places = new Map<string, number>();

export function deleteHost(id: string): Promise<void> {
  return edit("hosts", ({ hosts }) => {
    const at = hosts.findIndex((host) => host.id === id);
    if (at < 0) return;
    places.set(id, at);
    hosts.splice(at, 1);
  });
}

/** Undo `deleteHost`. */
export function restoreHost(host: Host): Promise<void> {
  const copy = plain(host);
  return edit("hosts", ({ hosts }) => {
    if (!hosts.some((item) => item.id === copy.id)) hosts.splice(places.get(copy.id) ?? hosts.length, 0, plain(copy));
  });
}

/** Resolves with the saved copy. */
export async function duplicateHost(id: string): Promise<Host> {
  const host = findHost(id);
  if (!host) throw new Error("This host no longer exists.");
  const names = new Set(sync.services.hosts.payload.hosts.map((item) => item.name));
  let name = `${host.name} copy`;
  for (let n = 2; names.has(name); n++) name = `${host.name} copy ${n}`;
  const at = now();
  const copy: Host = { ...plain(host), id: crypto.randomUUID(), name, created_at: at, updated_at: at };
  await saveHost(copy);
  return copy;
}

export const newGroup = (name = "", parentId?: string): HostGroup =>
  ({ id: crypto.randomUUID(), name, ...(parentId ? { parent_id: parentId } : {}), created_at: now() });

/** Add or change a group. `base` works like in `saveHost`. */
export function saveGroup(draft: HostGroup, base: HostGroup | undefined = findGroup(draft.id)): Promise<void> {
  const next = plain({ ...draft, name: draft.name.trim(), parent_id: draft.parent_id && draft.parent_id !== draft.id ? draft.parent_id : undefined });
  const before = base && plain(base);
  if (before && same(before, next)) return Promise.resolve();
  return edit("hosts", ({ groups }) => {
    const found = groups.find((group) => group.id === next.id);
    if (found) applyChanges(found, before ?? {}, next);
    else if (before) throw new Error(`The group ${before.name} was deleted on another device.`);
    else groups.push(plain(next));
  });
}

/** Its hosts become ungrouped and its child groups move up one level. */
export function deleteGroup(id: string): Promise<void> {
  return edit("hosts", (draft) => {
    const at = draft.groups.findIndex((group) => group.id === id);
    if (at < 0) return;
    const [{ parent_id: parent }] = draft.groups.splice(at, 1) as [HostGroup];
    for (const host of draft.hosts) if (host.group_id === id) delete host.group_id;
    for (const group of draft.groups) {
      if (group.parent_id !== id) continue;
      if (parent && parent !== group.id) group.parent_id = parent;
      else delete group.parent_id;
    }
  });
}

// The system of a host and when somebody last connected. The server learns that for an
// address, so every browser has it. A copy stays here: the next visit starts with the icons.
// Entries by the ID of a host are from before the server kept them.

export interface HostFacts { os?: string; name?: string; connected?: string }
const FACTS = "portal.hosts";
const [facts, setFacts] = createStore<Record<string, HostFacts>>(readStorage(localStorage, FACTS, {}));
/** User names keep their case, host names have none. */
const place = (host: { username: string; hostname: string; port: number }) => address({ ...host, hostname: host.hostname.toLowerCase() });
export const hostOs = (host: Host | undefined): string | undefined => host && (facts[place(host)]?.os ?? facts[host.id]?.os);
export const lastConnected = (host: Host): string | undefined => facts[place(host)]?.connected ?? facts[host.id]?.connected;
/** What the machine at this address calls itself. */
export const machineName = (target: Parameters<typeof place>[0]): string | undefined => facts[place(target)]?.name;
/** Whether the server still has to find out what system this address runs. */
export const unknownOs = (target: Parameters<typeof place>[0]): boolean => !facts[place(target)]?.os;

export function startFacts(): () => void {
  let gone = false;
  const read = async () => {
    const { facts: all } = await api<{ facts: HostFact[] }>("GET", "/api/hosts/facts");
    if (gone) return;
    const byId = Object.fromEntries(Object.entries(facts).filter(([key]) => !key.includes("@")));
    const byPlace = Object.fromEntries(all.map((fact) => [
      place({ username: fact.target_user, hostname: fact.target_host, port: fact.target_port }),
      { ...(fact.uname && { os: detectOs(fact.uname, fact.os_release) }), ...(fact.node && { name: fact.node }), ...(fact.connected_at && { connected: fact.connected_at }) },
    ]));
    setFacts(reconcile({ ...byId, ...byPlace }));
    writeStorage(localStorage, FACTS, facts);
  };
  // Only icons and an order depend on it. The next connection tries again.
  const deaf = onLive("facts", () => { read().catch(() => {}); });
  return () => { gone = true; deaf(); };
}

export type HostField = "name" | "hostname" | "port" | "username";
export type HostErrors = Partial<Record<HostField, string>>;

/** The port may still be the text of an input. */
export function validateHost(draft: { name: string; hostname: string; port: number | string; username: string }): HostErrors {
  const errors: HostErrors = {};
  if (!draft.name.trim()) errors.name = "Enter a name.";
  const hostname = hostnameError(draft.hostname.trim());
  if (hostname) errors.hostname = hostname;
  const port = String(draft.port ?? "").trim();
  if (!port) errors.port = "Enter a port.";
  else if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) errors.port = "Use a port from 1 to 65535.";
  const username = draft.username.trim();
  if (username && !/^[a-zA-Z_][a-zA-Z0-9_.-]{0,254}\$?$/.test(username)) {
    errors.username = /^[a-zA-Z_]/.test(username)
      ? "Use letters, digits, dots, hyphens and underscores only." : "Start with a letter or an underscore.";
  }
  return errors;
}

function hostnameError(hostname: string): string | undefined {
  if (!hostname) return "Enter an address.";
  if (hostname.length > 253) return "This address is longer than 253 characters.";
  const literal = /^\[(.*)\]$/.exec(hostname)?.[1] ?? hostname;
  if (isIpv6(literal.replace(/%.+$/, ""))) return undefined;
  // IPv4 addresses pass the DNS rules too.
  const labels = hostname.replace(/\.$/, "").split(".");
  if (labels.every((label) => /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label))) return undefined;
  if (hostname.includes("@")) return "Put the username in its own field.";
  if (hostname.includes(":")) return "This is not a valid IPv6 address. Put a port in its own field.";
  return "Use a hostname like server.example.com or an IP address.";
}

export function isIpv6(text: string): boolean {
  return /^[0-9a-fA-F:.]+$/.test(text) && text.includes(":") && URL.canParse(`http://[${text}]/`);
}
