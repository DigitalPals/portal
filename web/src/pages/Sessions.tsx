import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type JSX } from "solid-js";
import type { Session } from "../api/types";
import { quickConnect } from "../data/connect";
import { hostOs } from "../data/hosts";
import { openSession, sessionName } from "../data/names";
import { theme } from "../data/prefs";
import { activeSessions, clock, allSessions, markOf, refreshSessions, renameSession, sessionOutput } from "../data/sessions";
import { sync } from "../data/sync";
import { sessionHost, sessionTarget, tabs, updateTab } from "../data/tabs";
import { headline } from "../lib/activity";
import { focusBeside, moveBetweenCards } from "../lib/arrows";
import { go } from "../lib/router";
import { duration, matches } from "../lib/details";
import { address, ago, errorText } from "../lib/util";
import { askToEnd } from "../shell/actions";
import { openOverlay } from "../shell/overlays";
import { Button, createMenu, EmptyState, IconButton, OsTile, PageHeader, RenameInput, SearchField, toast, type MenuItem } from "../ui";
import { OutputDialog } from "./SessionOutput";
import "../styles/sessions.css";

const newest = (key: "created_at" | "ended_at") => (a: Session, b: Session) => Date.parse(b[key] ?? "") - Date.parse(a[key] ?? "");
const FEW = 8;

export default function Sessions(): JSX.Element {
  const [query, setQuery] = createSignal("");
  // What needs the owner, then by start time, so a card never moves while its session prints output.
  const needs = (session: Session) => Number(session.activity?.needs_you ?? 0);
  const running = createMemo(() => activeSessions().toSorted((a, b) => needs(b) - needs(a) || newest("created_at")(a, b)));
  const ended = createMemo(() => allSessions.list.filter((session) => !session.active).toSorted(newest("ended_at")));
  const found = (list: Session[]) => (query().trim() ? list.filter((session) => matches(query(), sessionName(session), address(sessionTarget(session)), headline(session.activity ?? {}), session.activity?.message, session.activity?.window_title)) : list);
  const [all, setAll] = createSignal(false);
  const [reading, setReading] = createSignal<Session>();
  const newSession = () => openOverlay({ kind: "palette", scope: { ask: "connect" } });
  let search: HTMLInputElement | undefined;
  let grid: HTMLDivElement | undefined;
  // Host names come with the profile; without them every card would change its name once.
  const ready = () => allSessions.ready && (sync.ready || sync.error !== undefined);

  return (
    <div class="page">
      <div class="page-inner">
        <PageHeader title="Sessions" search={<Show when={!ready() || allSessions.list.length > 0}>
          <SearchField value={query()} onInput={setQuery} placeholder="Search sessions" slash ref={(node) => { search = node; }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") grid?.querySelector<HTMLElement>(".session-open")?.focus();
              else if (event.key === "Enter" && query().trim() && found(running())[0]) openSession(found(running())[0]!);
              else return;
              event.preventDefault();
            }} />
        </Show>}>
          <Show when={allSessions.ready && allSessions.error}>
            <span class="badge" data-tone="warn" role="status" title={allSessions.error}>Not up to date</span>
          </Show>
          <Show when={running().length > 0}><Button variant="primary" icon="plus" aria-label="New session" onClick={newSession}><span class="wide">New session</span></Button></Show>
        </PageHeader>
        <Show when={ready()} fallback={
          <Show when={allSessions.error} fallback={<div class="session-grid loading" aria-busy="true"><For each={[0, 1, 2]}>{() => <div class="skeleton session-skeleton" />}</For></div>}>
            <EmptyState icon="alert" title="Can't load your sessions" actions={<Button icon="refresh" onClick={() => void refreshSessions()}>Try again</Button>}>{allSessions.error}</EmptyState>
          </Show>
        }>
          <Show when={running().length > 0} fallback={
            <Show when={!query().trim()}>
              <EmptyState icon="stack" title="No running sessions" actions={<Button variant="primary" icon="server" onClick={() => go({ page: "hosts" })}>Choose a host</Button>}>
                Close the tab or the laptop, the shell keeps running. You pick it up here, from any device.
              </EmptyState>
            </Show>
          }>
            <div class="session-grid" ref={grid} onKeyDown={(event) => moveBetweenCards(event, ".session-open", () => search?.focus())}><For each={found(running())}>{(session) => <SessionCard session={session} />}</For></div>
          </Show>
          <Show when={found(ended()).length > 0}>
            <section class="section" classList={{ first: found(running()).length === 0 && query().trim() !== "" }}>
              <h2 class="section-title">Recently ended</h2>
              <ul class="rows">
                <For each={all() || query().trim() ? found(ended()) : ended().slice(0, FEW)}>{(session) => <EndedRow session={session} onRead={() => setReading(session)} />}</For>
              </ul>
              <Show when={!all() && !query().trim() && ended().length > FEW}>
                <Button variant="ghost" class="session-more" icon="chevron-down" onClick={() => setAll(true)}>Show all {ended().length}</Button>
              </Show>
            </section>
          </Show>
          <Show when={query().trim() && !found(running()).length && !found(ended()).length}>
            <EmptyState icon="search" title="No session matches" actions={<Button onClick={() => { setQuery(""); search?.focus(); }}>Clear search</Button>}>Nothing has “{query().trim()}” in its name or address.</EmptyState>
          </Show>
        </Show>
      </div>
      <Show when={reading()}>{(session) => <OutputDialog session={session()} onClose={() => setReading(undefined)} />}</Show>
    </div>
  );
}

const sameHost = (session: Session) => quickConnect(sessionTarget(session));

function SessionCard(props: { session: Session }): JSX.Element {
  const [renaming, setRenaming] = createSignal(false);
  // Shown until the server has answered.
  const [newName, setNewName] = createSignal<string>();
  const menu = createMenu();
  let card!: HTMLElement;
  const name = () => newName() ?? sessionName(props.session);
  const tab = () => tabs.find((item) => item.id === props.session.session_id);
  const open = () => openSession(props.session);
  const focusName = () => card.querySelector<HTMLElement>(".session-open")?.focus({ preventScroll: true });

  const rename = async (next: string, byKey: boolean) => {
    setRenaming(false);
    if (byKey) focusName();
    if (next === sessionName(props.session)) return;
    const id = props.session.session_id;
    if (next) setNewName(next);
    try {
      await renameSession(id, next || null);
      updateTab(id, { name: next || sessionName(props.session), named: Boolean(next) });
    } catch (error) {
      toast(`Not renamed. ${errorText(error)}`, { kind: "error" });
    }
    setNewName(undefined);
  };
  const end = () => askToEnd(props.session.session_id, name(), focusBeside(card, ".session-open"));
  const items = (): MenuItem[] => [
    { label: tab() ? "Go to its tab" : "Open", icon: "terminal", onSelect: open },
    { label: "New session on this host", icon: "plus", onSelect: () => sameHost(props.session) },
    { label: "Rename", icon: "pencil", onSelect: () => setRenaming(true) },
    "separator",
    { label: "End session", icon: "stop", danger: true, onSelect: end },
  ];

  return (
    <article class="session" ref={card} aria-label={name()} onContextMenu={(event) => { if (!renaming()) menu.open(event, items()); }}>
      <div class="session-screen">
        <Thumbnail session={props.session} />
        <Show when={tab()}><span class="badge session-here">Open in a tab</span></Show>
      </div>
      <div class="session-info">
        <OsTile os={hostOs(sessionHost(props.session))} size={34} />
        <div class="lines">
          <Show when={renaming()} fallback={<button type="button" class="session-open" title={name()} onClick={open}>{name()}</button>}>
            <RenameInput label="Session name" value={name()} maxLength={80} onSave={rename} onCancel={() => { setRenaming(false); focusName(); }} />
          </Show>
          <span class="mono">{address(sessionTarget(props.session))}</span>
        </div>
        <div class="session-actions">
          <IconButton icon="stop" label="End session" onClick={end} />
          <IconButton icon="more" label="More" aria-expanded={menu.isOpen()} onClick={(event) => menu.open(event, items())} />
        </div>
      </div>
      <Says session={props.session} />
      <p class="session-times">
        <span>Started {ago(props.session.created_at, clock())}</span>
        <Show when={props.session.last_output_at}>{(at) => <span>Last output {ago(at(), clock())}</span>}</Show>
      </p>
      {menu.view()}
    </article>
  );
}

/** What the program in the session says about itself. */
function Says(props: { session: Session }): JSX.Element {
  const activity = () => props.session.activity ?? {};
  const progress = () => { const { state, progress } = activity(); return state === "working" && progress !== undefined ? `, ${progress}%` : ""; };
  return (
    <Show when={headline(activity())} fallback={<Show when={activity().window_title}>{(title) => <p class="session-says truncate" title={title()}>{title()}</p>}</Show>}>
      {(text) => (
        <p class="session-says">
          <Show when={markOf(props.session)}>{(mark) => <span class="dot" data-tone={mark()[0]} data-sign={mark()[2]} aria-hidden="true" />}</Show>
          <span class="lines"><strong>{text()}{progress()}</strong><Show when={activity().message}>{(message) => <span title={message()}>{message()}</span>}</Show></span>
        </p>
      )}
    </Show>
  );
}

function EndedRow(props: { session: Session; onRead: () => void }): JSX.Element {
  return (
    <li class="ended">
      <OsTile os={hostOs(sessionHost(props.session))} size={28} />
      <div class="lines">
        <button type="button" class="ended-open" title="Read the last output" onClick={props.onRead}>{sessionName(props.session)}</button>
        <span class="mono">{address(sessionTarget(props.session))}</span>
      </div>
      <Show when={props.session.ended_at}>
        {(at) => <span class="ended-times"><span>Ended {ago(at(), clock())}</span><span>Ran for {duration(props.session.created_at, at())}</span></span>}
      </Show>
      <div class="row ended-actions">
        <Button variant="ghost" class="wide-only" tabindex={-1} aria-hidden="true" onClick={props.onRead}>Last output</Button>
        <Button variant="ghost" icon="terminal" onClick={() => sameHost(props.session)} aria-label={`Connect again to ${sessionName(props.session)}`}><span class="wide-only">Connect again</span></Button>
      </div>
    </li>
  );
}

/** The last screen of a session. Loads only in view, and again only after new output. */
function Thumbnail(props: { session: Session }): JSX.Element {
  let box!: HTMLDivElement;
  let canvas!: HTMLCanvasElement;
  let output: Uint8Array | undefined;
  let shown: string | undefined;
  let busy = false;
  const [visible, setVisible] = createSignal(false);
  const [drawn, setDrawn] = createSignal(false);
  const [width, setWidth] = createSignal(0);
  const abort = new AbortController();
  onCleanup(() => abort.abort());
  onMount(() => {
    const observer = new IntersectionObserver((entries) => setVisible(entries.at(-1)!.isIntersecting), { rootMargin: "160px" });
    observer.observe(box);
    let settle: ReturnType<typeof setTimeout> | undefined;
    const sizes = new ResizeObserver(() => { clearTimeout(settle); settle = setTimeout(() => setWidth(box.clientWidth), width() ? 150 : 0); });
    sizes.observe(box);
    onCleanup(() => { observer.disconnect(); sizes.disconnect(); clearTimeout(settle); });
  });
  const stamp = () => props.session.last_output_at ?? props.session.created_at;

  const draw = async (): Promise<void> => {
    if (busy || !visible()) return;
    busy = true;
    const mine = stamp(), colors = theme(), size = width();
    try {
      if (shown !== mine) output = await sessionOutput(props.session.session_id, 64 * 1024, abort.signal);
      const { renderThumbnail } = await import("../terminal/thumbnail");
      if (abort.signal.aborted) return;
      shown = mine;
      if (output) {
        await renderThumbnail(canvas, output);
        setDrawn(true);
      }
    } catch {
      // A missing picture is not worth a message; the next output tries again.
      shown = mine;
    } finally {
      busy = false;
    }
    if (!abort.signal.aborted && (stamp() !== mine || theme() !== colors || width() !== size)) void draw();
  };
  createEffect(on([visible, stamp, theme, width], () => { void draw(); }));

  return (
    <div class="session-thumb" ref={box} data-drawn={drawn() ? "" : undefined} aria-hidden="true">
      <canvas ref={canvas} />
      <Show when={!drawn()}><span class="session-lines"><i /><i /><i /><i /></span></Show>
    </div>
  );
}
