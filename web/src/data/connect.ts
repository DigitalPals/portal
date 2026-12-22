import { createSignal } from "solid-js";
import type { Host } from "../api/types";
import { address, readStorage, writeStorage } from "../lib/util";
import { openOverlay } from "../shell/overlays";
import { toast } from "../ui/toast";
import { vaultAccess, vaultSettled } from "../vault/vault";
import { isIpv6, validateHost } from "./hosts";
import { sync } from "./sync";
import { openTab, type Target } from "./tabs";

// Chosen in this browser: the desktop does not sync its own default key.
const DEFAULT_KEY = "portal.defaultKey";
const [chosenKey, setChosenKey] = createSignal(readStorage<string | null>(localStorage, DEFAULT_KEY, null));
export function setDefaultKey(id: string | undefined): void {
  setChosenKey(id ?? null);
  writeStorage(localStorage, DEFAULT_KEY, id ?? null);
}
/** The key for hosts that do not name one: the chosen key, or the only key there is. */
export function defaultKeyId(): string | undefined {
  const keys = sync.services.vault.payload.keys;
  const has = (id: string | null | undefined) => (keys.some((key) => key.id === id) ? id! : undefined);
  return has(chosenKey()) ?? has(sync.services.settings.payload.portal_hub?.default_vault_key_id) ?? (keys.length === 1 ? keys[0]!.id : undefined);
}

/**
 * Which vault key signs in to a host. A browser has no SSH agent and no key files,
 * so those hosts use the default vault key when there is one. Without a key the
 * server's own prompt (password, 2FA) appears in the terminal. `required` means the
 * host is set up for a key, so it is worth asking to unlock the vault first.
 */
export function keyFor(host?: Host): { id?: string; required: boolean } {
  const auth = host?.auth;
  if (auth?.type === "password" || auth?.type === "keyboard_interactive") return { required: false };
  const own = auth?.type === "public_key" ? auth.vault_key_id : undefined;
  const id = own && sync.services.vault.payload.keys.some((key) => key.id === own) ? own : defaultKeyId();
  return { id, required: auth?.type === "public_key" && id !== undefined };
}

async function open(name: string, target: Target, host: Host | undefined, run: string | undefined, useKey: boolean): Promise<void> {
  const key = keyFor(host);
  if (useKey && key.id) await vaultSettled(key.required);
  if (useKey && key.required && vaultAccess() !== "unlocked") {
    openOverlay({
      kind: "unlock",
      hostName: name,
      withoutKey: () => void open(name, target, host, run, false),
      retry: () => void open(name, target, host, run, true),
    });
    return;
  }
  const keyId = useKey && vaultAccess() === "unlocked" ? key.id : undefined;
  openTab({ id: crypto.randomUUID(), hostId: host?.id, name, target, keyId, run, attach: false });
}

/** Start a new session on a saved host, optionally typing a command once it is up. */
export function connect(host: Host, run?: string): void {
  if (host.protocol === "vnc") {
    toast("Remote desktops open in the Portal desktop app only.", { kind: "info" });
    return;
  }
  if (!host.username.trim()) {
    openOverlay({ kind: "host", host, focus: "username" });
    return;
  }
  void open(host.name, { hostname: host.hostname, port: host.port, username: host.username }, host, run, true);
}

/** Run one command on several hosts, each in its own tab. Asks about a locked vault once. */
export function connectAll(all: Host[], run: string): void {
  if (all.length === 1) return connect(all[0]!, run);
  const hosts = all.filter((host) => host.protocol === "ssh" && host.username.trim());
  if (hosts.length < all.length) toast(`Skipped ${all.filter((host) => !hosts.includes(host)).map((host) => host.name).join(", ")}: no username.`, { kind: "error" });
  const start = (useKey: boolean) => {
    for (const host of hosts) open(host.name, { hostname: host.hostname, port: host.port, username: host.username }, host, run, useKey);
  };
  const locked = vaultAccess() === "unlocked" ? [] : hosts.filter((host) => keyFor(host).required);
  if (!locked.length) return start(true);
  openOverlay({
    kind: "unlock",
    hostName: locked.length === 1 ? locked[0]!.name : `${locked[0]!.name} (and ${locked.length - 1} more)`,
    withoutKey: () => start(false),
    retry: () => connectAll(hosts, run),
  });
}

/** An address the way people type or paste it. */
export interface Address {
  username?: string;
  hostname: string;
  port?: number;
  /** What an ssh command also said and a browser does not use, such as "-i ~/.ssh/id_ed25519". */
  left?: string;
}

/** ssh's own options: letters that stand alone, then one that takes a value. */
const OPTION = /^-([46AaCfGgKkMNnqsTtVvXxYy]*)(?:([BbcDEeFIiJLlmOoPpQRSWw])(.*))?$/;

/** "web", "john@[::1]:22", "ssh://john@web:2222", "$ ssh -i key -l john web uptime". */
export function readAddress(input: string): Address | undefined {
  const parts = input.trim().replace(/^[$#%>]\s+/, "").replace(/^ssh:\/\//i, "").match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) ?? [];
  const command = /^ssh$/i.test(parts[0] ?? "") && parts.shift() !== undefined;
  const left: string[] = [];
  let where: string | undefined, username: string | undefined, port: string | undefined;
  for (let part = parts.shift(); part; part = parts.shift()) {
    if (part[0] !== "-") {
      // Everything behind the address is a command to run there.
      if (where) { left.push(part, ...parts); break; }
      where = part;
      continue;
    }
    const [, flags, option, rest] = OPTION.exec(part) ?? [];
    const value = option && (rest || parts.shift());
    if (flags === undefined || (option && !value)) return undefined;
    if (option === "p" && !port) port = value;
    else if (option === "l" && !username) username = value;
    else { left.push(rest || !value ? part : `${part} ${value}`); continue; }
    if (flags) left.push("-" + flags);
  }
  if (!where || (left.length && !command)) return undefined;
  const at = where.indexOf("@");
  if (at === 0) return undefined;
  if (at > 0) username ??= where.slice(0, at);
  let hostname = where.slice(at + 1).replace(/\/$/, "");
  if (!isIpv6(hostname)) {
    const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(hostname);
    if (!match) return undefined;
    hostname = match[1]!;
    port = match[2] ?? port;
  }
  // The rules for a saved host also keep out a leading dash and other surprises.
  if (Object.keys(validateHost({ name: "-", hostname, port: port ?? 22, username: username ?? "" })).length) return undefined;
  return {
    hostname: hostname.replace(/^\[|\]$/g, ""),
    ...(username && { username }), ...(port && { port: Number(port) }), ...(left.length && { left: left.join(" ") }),
  };
}

/** An address that is complete enough to connect to. */
export function parseTarget(input: string): (Target & Pick<Address, "left">) | undefined {
  const found = readAddress(input);
  return found?.username ? { ...found, username: found.username, port: found.port ?? 22 } : undefined;
}

/** For a form with a field for each part. A plain hostname has nothing to take apart. */
export function splitAddress(input: string): Address | undefined {
  const found = readAddress(input);
  return found?.hostname === input.trim() ? undefined : found;
}

/** Connect without saving a host. Uses the saved host when the address matches one. */
export function quickConnect({ hostname, port, username }: Target): void {
  const target = { hostname, port, username };
  const saved = sync.services.hosts.payload.hosts.find((host) => host.protocol === "ssh"
    && host.hostname.toLowerCase() === target.hostname.toLowerCase() && host.port === target.port && host.username === target.username);
  if (saved) connect(saved);
  else void open(address(target), target, undefined, undefined, true);
}
