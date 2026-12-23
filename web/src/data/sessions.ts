import { batch, createEffect, createRoot, createSignal, on } from "solid-js";
import { createStore, produce, reconcile } from "solid-js/store";
import { ApiError, api, request } from "../api/http";
import type { Session } from "../api/types";
import { currentPage } from "../lib/router";
import { onLive } from "./live";
import { tabs } from "./tabs";

// Sessions known to the server: running ones, and ended ones until the server prunes them.
const [state, setState] = createStore<{ ready: boolean; error?: string; list: Session[] }>({ ready: false, list: [] });
export { state as allSessions };
export const activeSessions = (): Session[] => state.list.filter((session) => session.active);
/** Where something happened that the owner has not seen yet, in any browser. */
export const needing = (): Session[] => activeSessions().filter((session) => session.activity?.needs_you);

/** The dot of a session whose program said what it does: its colour, its words, and a sign for who sees no colours. */
export type Mark = [tone: string, text: string, sign?: string];
export function markOf(session: Session | undefined): Mark | undefined {
  const { state, needs_you } = session?.activity ?? {};
  return state === "error" ? ["danger", "failed", "×"]
    : state === "done" ? ["ok", "done", "✓"]
    : needs_you ? ["warn", "needs you", "!"]
    // Somebody looked at its question and left it open.
    : state === "blocked" ? ["", "waiting", "?"]
    : state === "working" ? ["", "working", "…"] : undefined;
}

/** Ticks every 30 seconds, for relative times. */
const [clock, setClock] = createSignal(Date.now());
export { clock };

let generation = 0;
let running: Promise<void> | undefined;
let again = false;

async function read(mine: number): Promise<void> {
  do {
    again = false;
    try {
      const { sessions } = await api<{ sessions: Session[] }>("GET", "/api/sessions");
      if (mine !== generation) return;
      batch(() => {
        setState("list", reconcile(sessions, { key: "session_id", merge: true }));
        setState({ ready: true, error: undefined });
      });
    } catch (error) {
      if (mine !== generation) return;
      setState("error", (error as Error).message);
    }
  } while (again);
  running = undefined;
}

/** A call during a read asks once more, because that read can predate the change. */
export function refreshSessions(): Promise<void> {
  again = running !== undefined;
  return (running ??= read(generation));
}

/**
 * The server says when the list changes. The rest is for the times of the last output, and for
 * what got lost: often on the sessions page, rarely elsewhere, and only while the page is visible.
 */
export function startSessions(): () => void {
  const mine = ++generation;
  let timer: ReturnType<typeof setTimeout>;
  const visible = () => document.visibilityState === "visible";
  const tick = async () => {
    clearTimeout(timer);
    if (!visible()) return;
    setClock(Date.now());
    await refreshSessions();
    if (mine !== generation) return;
    clearTimeout(timer);
    timer = setTimeout(tick, currentPage() === "sessions" ? 4000 : 30_000);
  };
  const dispose = createRoot((dispose) => {
    // A tab that connects, ends or closes changes the list.
    createEffect(on(() => [currentPage() === "sessions", tabs.map((tab) => tab.status).join()], () => { void tick(); }));
    return dispose;
  });
  document.addEventListener("visibilitychange", tick);
  const deaf = onLive("sessions", () => void refreshSessions());
  return () => {
    generation++;
    deaf();
    running = undefined;
    clearTimeout(timer);
    dispose();
    document.removeEventListener("visibilitychange", tick);
    setState({ ready: false, error: undefined, list: [] });
  };
}

/** Stop the remote shell for good. */
export async function endSession(id: string): Promise<void> {
  await request("DELETE", `/api/sessions/${id}`).catch((error: unknown) => {
    if (!(error instanceof ApiError && error.status === 404)) throw error; // It ended by itself.
  });
  setState(produce((draft) => {
    const session = draft.list.find((item) => item.session_id === id);
    if (session) { session.active = false; session.ended_at = new Date().toISOString(); }
  }));
}

export async function renameSession(id: string, name: string | null): Promise<void> {
  await api("PATCH", `/api/sessions/${id}`, { display_name: name });
  await refreshSessions();
}

/** The last output of a session as raw terminal bytes. */
export async function sessionOutput(id: string, bytes: number, signal?: AbortSignal): Promise<Uint8Array> {
  const response = await request("GET", `/api/sessions/${id}/output?bytes=${bytes}`, undefined, signal);
  return new Uint8Array(await response.arrayBuffer());
}
