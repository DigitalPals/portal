import { batch, createEffect, createRoot, createSignal, on } from "solid-js";
import { createStore, produce, reconcile } from "solid-js/store";
import { ApiError, api, request } from "../api/http";
import type { HubSession } from "../api/types";
import { currentPage } from "../lib/router";
import { tabs } from "./tabs";

// Sessions known to the Hub: running ones, and ended ones until the Hub prunes them.
const [state, setState] = createStore<{ ready: boolean; error?: string; list: HubSession[] }>({ ready: false, list: [] });
export { state as hubSessions };
export const activeSessions = (): HubSession[] => state.list.filter((session) => session.active);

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
      const { sessions } = await api<{ sessions: HubSession[] }>("GET", "/api/sessions");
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

/** Poll while the page is visible: often on the sessions page, rarely elsewhere. */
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
  return () => {
    generation++;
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
