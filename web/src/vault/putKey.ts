import { createEffect, createRoot, createSignal } from "solid-js";
import type { Host, VaultKey } from "../api/types";
import { connect } from "../data/connect";
import { findHost, saveHost } from "../data/hosts";
import { plain } from "../data/patch";
import { hostOf, tabs, type Tab } from "../data/tabs";
import { go } from "../lib/router";
import { address, errorText } from "../lib/util";
import { openOverlay } from "../shell/overlays";
import { terminal } from "../terminal/registry";
import { toast } from "../ui/toast";
import { publicPartInWorker } from "./encrypt";
import { currentSecret, unlockVault } from "./vault";

// A key of the vault goes onto a host, over the connection of a terminal in which the owner
// has signed in. The server does the work there (server/src/web/install_key.rs). From then on
// the host signs in with that key.

/** The name of the key that is on its way, by tab. */
const [underway, setUnderway] = createSignal<ReadonlyMap<string, string>>(new Map());
export const keyUnderway = (tab: string): string | undefined => underway().get(tab);

/**
 * The line that the host gets. The public key in the list is not good enough for that: somebody with a
 * stolen login could have put their own there, and would get into the host with it. So it comes from the
 * private key, which only the passkey opens. The name tells the owner of the host whose key it is.
 */
async function lineOf({ name, encryption, fingerprint }: VaultKey): Promise<string> {
  await unlockVault();
  const { public_key } = await publicPartInWorker(plain({ encryption, fingerprint }), currentSecret);
  return `${public_key} ${[...name.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")].slice(0, 100).join("")}`.trim();
}

/** Resolves when the terminal is connected. The owner may have to look at the key of a new host first. */
const connected = (id: string): Promise<void> => new Promise((resolve, reject) => createRoot((dispose) => createEffect(() => {
  const status = tabs.find((tab) => tab.id === id)?.status;
  if (status === "connected") resolve();
  else if (status === "ended") reject(new Error("The session ended before that."));
  else if (!status) reject(new Error("The terminal was closed before that."));
  else return;
  queueMicrotask(dispose);
})));

/** A new terminal of this host, signed in the way the host is set up. Resolves with its ID. */
const openTerminal = (host: Host): Promise<string> => new Promise((resolve, reject) => {
  const before = new Set(tabs.map((tab) => tab.id));
  connect(host);
  createRoot((dispose) => {
    // The vault is open by now, so there is little to wait for.
    const limit = setTimeout(() => { dispose(); reject(new Error("The terminal did not open.")); }, 10_000);
    createEffect(() => {
      const tab = tabs.find((tab) => !before.has(tab.id) && tab.hostId === host.id);
      if (!tab) return;
      clearTimeout(limit);
      resolve(tab.id);
      queueMicrotask(dispose);
    });
  });
});

const sentence = (text: string): string => text[0]!.toUpperCase() + text.slice(1) + (/[.!?]$/.test(text) ? "" : ".");
const didNot = (key: VaultKey, place: string, error: unknown) => toast(`${key.name} is not on ${place}. ${sentence(errorText(error))}`, { kind: "error" });

/** From the vault: a terminal opens, the owner signs in there as always, and the key follows. */
export async function putOnHost(key: VaultKey, host: Host): Promise<void> {
  let line: string, id: string;
  try {
    line = await lineOf(key);
    // A terminal of this host that is open saves the sign-in.
    const open = tabs.find((tab) => tab.status === "connected" && address(tab.target) === address(host));
    if (open) go({ tab: open.id });
    id = open?.id ?? await openTerminal(host);
  } catch (error) {
    return didNot(key, host.name, error);
  }
  await put(id, key, line, host);
}

/** From a terminal: the owner has signed in there, or is about to. */
export async function putFromTab(key: VaultKey, tab: Tab): Promise<void> {
  const { id } = tab, place = placeOf(tab);
  let line: string;
  try { line = await lineOf(key); } catch (error) { return didNot(key, place, error); }
  await put(id, key, line);
}

export const placeOf = (tab: Tab): string => hostOf(tab)?.name ?? address(tab.target);

/** `asked`: the host that was chosen. Two can have the same address, and the terminal can be of the other one. */
async function put(id: string, key: VaultKey, line: string, asked?: Host): Promise<void> {
  const tab = tabs.find((item) => item.id === id);
  if (!tab) return;
  const hostId = asked?.id ?? tab.hostId, target = { ...tab.target }, place = asked?.name ?? placeOf(tab);
  const mark = (name?: string) => setUnderway((all) => { const next = new Map(all); if (name) next.set(id, name); else next.delete(id); return next; });
  mark(key.name);
  try {
    await connected(id);
    await terminal(id)!.installKey(line);
  } catch (error) {
    return didNot(key, place, error);
  } finally {
    mark();
  }
  const host = findHost(hostId);
  // Somebody can have changed the host meanwhile, or never saved it.
  if (!host || address(host) !== address(target)) {
    toast(`The key ${key.name} is on ${place}. Save the host to sign in with it next time.`, { kind: "ok", action: {
      label: "Save host", run: () => openOverlay({ kind: "host", draft: { ...target, auth: { type: "public_key", vault_key_id: key.id } } }), leads: true,
    } });
    return;
  }
  try {
    await saveHost({ ...plain(host), auth: { type: "public_key", vault_key_id: key.id } }, host);
  } catch (error) {
    toast(`The key ${key.name} is on ${place}, but you still sign in as before. ${errorText(error)}`, { kind: "error" });
    return;
  }
  toast(`The key ${key.name} is on ${place}. You sign in with it from now on.`, { kind: "ok", action: { label: "Try it", run: () => connect(findHost(host.id) ?? host), leads: true } });
}
