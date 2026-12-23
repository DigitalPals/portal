import { createMemo, createRoot } from "solid-js";
import type { Session } from "../api/types";
import { activeSessions } from "./sessions";
import { openTab, sessionHost, sessionTarget, tabs, type Tab } from "./tabs";

// What a session is called: the name the user gave it, else the name of its host. Two
// sessions that would look the same get a number, and keep it for as long as they run.

const plainName = (session: Session): string => session.display_name ?? sessionHost(session)?.name ?? session.target_host;

/** `before` is the last result: whoever had a name keeps it when an older session ends. */
export function number(all: { id: string; name: string }[], before: Map<string, string>): Map<string, string> {
  const names = new Map<string, string>(), taken = new Set<string>();
  const give = (id: string, name: string) => { names.set(id, name); taken.add(name); };
  for (const { id, name } of all) {
    const old = before.get(id);
    if (old?.startsWith(name) && /^( \d+)?$/.test(old.slice(name.length)) && !taken.has(old)) give(id, old);
  }
  for (const { id, name } of all) {
    if (names.has(id)) continue;
    let free = name;
    for (let n = 2; taken.has(free); n++) free = `${name} ${n}`;
    give(id, free);
  }
  return names;
}

const names = createRoot(() => createMemo<Map<string, string>>((before) => {
  // Oldest first, so the first one keeps the plain name.
  const sessions = activeSessions().map((session) => ({ id: session.session_id, name: plainName(session), at: session.created_at })).sort((a, b) => a.at.localeCompare(b.at));
  const known = new Set(sessions.map(({ id }) => id));
  return number([...sessions, ...tabs.filter((tab) => !known.has(tab.id)).map(({ id, name }) => ({ id, name }))], before);
}, new Map()));

export const sessionName = (session: Session): string => names().get(session.session_id) ?? plainName(session);
/** A name the user gave wins over the title a program sets. */
export const tabName = (tab: Tab): string => (tab.named ? tab.name : names().get(tab.id) ?? tab.name);
export const tabTitle = (tab: Tab): string => (!tab.named && tab.title) || tabName(tab);

/** Attach to a session the server already has. */
export function openSession(session: Session, place?: (id: string) => void): void {
  openTab({ id: session.session_id, hostId: sessionHost(session)?.id, name: plainName(session), named: Boolean(session.display_name), target: sessionTarget(session), attach: true }, place);
}
