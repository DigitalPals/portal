import { batch, createSignal } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { readEvents } from "../api/events";
import { ApiError, api, sessionKey } from "../api/http";
import type { Payloads, ServiceName, SyncResponse } from "../api/types";
import { announce } from "./live";
import { same } from "./patch";

// Profile data lives on the server. The store shows the server's copy with unsaved local
// edits applied on top. An edit is a function on the payload, so after a revision
// conflict it is applied again to the newer payload instead of overwriting it.
//
// One loop (`work`) does every request, one at a time. A read that overlaps a save
// could otherwise answer last and put older data back.

type Services = SyncResponse["services"];
type Revisions = Partial<Record<ServiceName, string>>;
type Edit = { service: ServiceName; apply: (draft: never) => void; done: () => void; fail: (error: unknown) => void };

const URL = "/api/sync/v2";
const names: ServiceName[] = ["hosts", "snippets", "vault"];
const empty = (): Services => ({
  hosts: { revision: "", payload: { hosts: [], groups: [] }, tombstones: [] },
  snippets: { revision: "", payload: { snippets: [] }, tombstones: [] },
  vault: { revision: "", payload: { keys: [] }, tombstones: [] },
});

const [sync, setStore] = createStore<{ ready: boolean; error?: string; services: Services }>({ ready: false, services: empty() });
const [online, setOnline] = createSignal(true);
const [unsaved, setUnsaved] = createSignal(0);
/** `unsaved` counts edits the server does not have yet, for example while offline. */
export { sync, online, unsaved };

let remote = empty();
let queue: Edit[] = [];
/** The user whose edits these are. */
let owner = "";
/** The server has newer data than `remote`, or nothing was loaded yet. */
let stale = true;
/** Revisions announced during a request. They are compared once it is done. */
let announced: Revisions | undefined;
let requesting = false;
let working: Promise<void> | undefined;
let generation = 0;
let failures = 0;
let retry: ReturnType<typeof setTimeout> | undefined;
let early: { key: string; answer: Promise<SyncResponse> } | undefined;
let connect = (): void => {};

/** Older profiles can miss lists that every reader here relies on. */
function normalize(services: Services): Services {
  const base = empty();
  for (const name of names) {
    const state = services[name];
    if (state) Object.assign(base, { [name]: { ...state, payload: { ...base[name].payload, ...(state.payload ?? {}) } } });
  }
  return base;
}

const behind = (revisions: Revisions): boolean =>
  names.some((name) => revisions[name] !== undefined && revisions[name] !== remote[name].revision);

/** The server's payload with `edits` applied. An edit that throws is left out and reported. */
function withEdits(name: ServiceName, edits: Edit[], refused?: (edit: Edit, error: unknown) => void): unknown {
  let payload: unknown = structuredClone(remote[name].payload);
  for (const edit of edits) {
    if (edit.service !== name) continue;
    const before = refused && structuredClone(payload);
    try {
      edit.apply(payload as never);
    } catch (error) {
      if (refused) payload = before;
      refused?.(edit, error);
    }
  }
  return payload;
}

const leave = (event: BeforeUnloadEvent): void => event.preventDefault();
/** Leaving the page would lose what waits, also on the sign-in page. */
function count(): void {
  setUnsaved(queue.length);
  (queue.length ? addEventListener : removeEventListener)("beforeunload", leave as EventListener);
}

function show(only: ServiceName[] = names): void {
  batch(() => {
    // Reconciling keeps the objects of unchanged items, so their rows do not render again.
    for (const name of only) {
      const { revision } = remote[name];
      setStore("services", name, reconcile({ revision, tombstones: [], payload: withEdits(name, queue) } as never, { key: "id", merge: true }));
    }
    count();
  });
}

function finish(edits: Edit[], settle: (edit: Edit) => void): void {
  queue = queue.filter((edit) => !edits.includes(edit));
  show([...new Set(edits.map((edit) => edit.service))]);
  edits.forEach(settle);
}

/** What a save has to send. Edits that change nothing are left out. */
function changes(edits: Edit[]): Record<string, unknown> | undefined {
  const services: Record<string, unknown> = {};
  for (const name of new Set(edits.map((edit) => edit.service))) {
    const payload = withEdits(name, edits, (edit, error) => finish([edit], () => edit.fail(error)));
    if (!same(payload, remote[name].payload)) {
      services[name] = { expected_revision: remote[name].revision || "0", payload, tombstones: remote[name].tombstones ?? [] };
    }
  }
  return Object.keys(services).length ? services : undefined;
}

// 502 to 504 come from a proxy in front of a server that is restarting.
const unreachable = (error: unknown): boolean => error instanceof ApiError && [0, 502, 503, 504].includes(error.status);
/** A connection that died without a word would hold up everything after it. */
const limit = () => AbortSignal.timeout(30_000);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Start the first read before the sign-in was checked, which saves a round trip. */
export function preload(): void {
  const key = sessionKey();
  if (!key) return;
  early = { key, answer: api<SyncResponse>("GET", URL, undefined, limit()) };
  early.answer.catch(() => {}); // Whoever reads asks again.
}

function read(): Promise<SyncResponse> {
  const ask = () => api<SyncResponse>("GET", URL, undefined, limit());
  const answer = early?.key === sessionKey() ? early.answer.catch(ask) : ask();
  early = undefined;
  return answer;
}

async function work(mine: number): Promise<void> {
  await Promise.resolve(); // Edits made together are saved together.
  for (let conflicts = 0; mine === generation && (stale || queue.length); ) {
    const reading = stale;
    const edits = reading ? [] : queue.slice();
    const services = changes(edits);
    const sent = edits.filter((edit) => queue.includes(edit));
    if (!reading && !services) {
      finish(sent, (edit) => edit.done());
      continue;
    }
    stale = false;
    announced = undefined;
    requesting = true;
    try {
      const response = await (reading ? read() : api<SyncResponse>("PUT", URL, { services }, limit()));
      if (mine !== generation) return;
      remote = normalize(response.services);
      queue = queue.filter((edit) => !sent.includes(edit));
      if (announced && behind(announced)) stale = true;
      failures = 0;
      // A stream from before the server was away can look open while it is dead.
      if (!online()) connect();
      batch(() => {
        show();
        setStore({ ready: true, error: undefined });
        setOnline(true);
      });
      if (!reading) conflicts = 0;
      for (const edit of sent) edit.done();
    } catch (error) {
      if (mine !== generation) return;
      if (reading) stale = true;
      if (unreachable(error)) {
        // Edits stay queued. When the server did save but its answer got lost, the retry
        // meets a newer revision, reads it and finds nothing left to change.
        setOnline(false);
        if (!sync.ready) setStore("error", (error as Error).message);
        clearTimeout(retry);
        retry = setTimeout(() => void run(), Math.min(30_000, 1000 * 2 ** failures++));
        return;
      }
      if (error instanceof ApiError && error.status === 409 && ++conflicts < 6) {
        stale = true;
        if (conflicts > 1) await sleep(conflicts * 150 * Math.random());
        continue;
      }
      if (reading) stale = false; // The next event or a manual refresh tries again.
      if (!sync.ready) setStore("error", (error as Error).message);
      const reason = error instanceof ApiError && error.status === 409
        ? new Error("Other devices kept changing the same data. Try again.") : error;
      finish(reading ? queue : sent, (edit) => edit.fail(reason));
    } finally {
      if (mine === generation) requesting = false;
    }
  }
}

function run(): Promise<void> {
  if (working) return working;
  clearTimeout(retry);
  const job = work(generation).finally(() => {
    if (working !== job) return;
    working = undefined;
    // Something asked for work while the loop was ending.
    if ((stale || queue.length) && online()) void run();
  });
  return (working = job);
}

/** Read the profile again. */
export function refresh(): Promise<void> {
  stale = true;
  return run();
}

/**
 * Change synced data. Shows at once, then saves. While the server is out of reach the
 * edit waits and the promise stays open. It rejects, and the change disappears
 * again, when the server refuses it or `apply` throws. `apply` can run several times:
 * look items up by id and do nothing when they are gone.
 */
export function edit<K extends ServiceName>(service: K, apply: (draft: Payloads[K]) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    queue.push({ service, apply: apply as Edit["apply"], done: resolve, fail: reject });
    show([service]);
    void run();
  });
}

/** Give up what is not saved yet. */
export function dropUnsaved(reason = "You signed out before this was saved."): void {
  finish(queue, (edit) => edit.fail(new Error(reason)));
}

/**
 * Load the profile and follow changes made on other devices. Edits that are not
 * saved when the sign-in ends stay in memory and are sent when `user` is back.
 * `keep` leaves the data too, for a dialog that stays open behind the lock.
 */
export function startSync(user = ""): (keep?: boolean) => void {
  if (user !== owner) dropUnsaved("Someone else signed in before this was saved.");
  owner = user;
  generation++;
  let stream: AbortController | undefined;
  let reopen: ReturnType<typeof setTimeout>;
  let drops = 0;
  let hiddenAt = 0;
  let beat = Date.now();

  connect = () => {
    clearTimeout(reopen);
    stream?.abort();
    const { signal } = (stream = new AbortController());
    let first = true;
    readEvents(URL + "/events", signal, (type, data) => {
      if (type !== "sync") return announce(type);
      drops = 0;
      // A new stream starts with this one. What the old one missed, nobody said.
      if (first) for (const other of ["sessions", "facts"]) announce(other);
      first = false;
      const { services } = JSON.parse(data) as { services: Revisions };
      if (requesting) announced = services;
      else {
        if (behind(services)) stale = true;
        if (stale || queue.length) void run();
        else setOnline(true);
      }
    }).catch(() => {}).then(() => {
      if (signal.aborted) return;
      // One dropped stream says little. After a second one a read finds out whether the server is gone.
      if (++drops > 1) void refresh();
      reopen = setTimeout(connect, Math.min(30_000, 500 * 2 ** drops));
    });
  };
  // The same after sleep. The first message of a new stream tells whether anything changed.
  const pulse = setInterval(() => {
    if (Date.now() - beat > 150_000) connect();
    beat = Date.now();
  }, 60_000);
  const wake = () => {
    if (document.visibilityState === "hidden") hiddenAt = Date.now();
    else if (!online() || Date.now() - hiddenAt > 60_000) connect();
  };
  const back = () => connect();
  // Not taken at its word: the server can still be reachable, for example on this computer.
  const lost = () => void refresh();

  void refresh();
  connect();
  document.addEventListener("visibilitychange", wake);
  addEventListener("online", back);
  addEventListener("offline", lost);
  return (keep) => {
    generation++;
    stream?.abort();
    clearTimeout(reopen);
    clearTimeout(retry);
    clearInterval(pulse);
    connect = () => {};
    document.removeEventListener("visibilitychange", wake);
    removeEventListener("online", back);
    removeEventListener("offline", lost);
    stale = true;
    requesting = false;
    working = undefined;
    failures = 0;
    if (keep) return;
    remote = empty();
    batch(() => {
      setStore({ ready: false, error: undefined, services: empty() });
      setOnline(true);
    });
  };
}
