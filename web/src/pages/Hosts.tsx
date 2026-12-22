import { createEffect, createMemo, createSelector, createSignal, For, on, onCleanup, onMount, Show, type JSX } from "solid-js";
import type { Host, HubSession } from "../api/types";
import { connect, parseTarget, quickConnect, splitAddress } from "../data/connect";
import { hostOs, lastConnected } from "../data/hosts";
import { openSession, sessionName } from "../data/names";
import { activeSessions, clock, hubSessions } from "../data/sessions";
import { refresh, sync } from "../data/sync";
import { sessionHost, sessionTarget } from "../data/tabs";
import { bestHost, filterHosts, indexHosts, sections, step, type Arrow, type Section, type Sort } from "../lib/hostlist";
import { go, hrefOf } from "../lib/router";
import { plural } from "../lib/text";
import { address, ago, readStorage, writeStorage } from "../lib/util";
import { openOverlay, overlay } from "../shell/overlays";
// Not from "../ui": that would put the whole kit in the first load.
import { Button, EmptyState, IconButton, Kbd, PageHeader, SearchField } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { createMenu } from "../ui/Menu";
import { osLabel, OsTile } from "../ui/os";
import "../styles/hosts.css";

const VIEW = "portal.hosts.view";
const [view, setView] = createSignal<{ sort: Sort; collapsed: string[] }>({ sort: "name", collapsed: [], ...readStorage(localStorage, VIEW, {}) });
/** How the list looks in this browser. */
export { view };
export const change = (patch: Partial<ReturnType<typeof view>>) => { setView({ ...view(), ...patch }); writeStorage(localStorage, VIEW, { ...readStorage(localStorage, VIEW, {}), ...patch }); };
const toggle = (id: string) => change({ collapsed: view().collapsed.includes(id) ? view().collapsed.filter((item) => item !== id) : [...view().collapsed, id] });

const loadMore = () => import("../shell/more");

const hasKeyboard = matchMedia("(hover: hover) and (pointer: fine)");
const touch = matchMedia("(hover: none)");
const narrow = matchMedia("(max-width: 960px)");
const endpoint = (hostname: string, port: number, username: string) => `${username}@${hostname}:${port}`;
const systemName = (host: Host) => osLabel(hostOs(host));

export function Hosts(): JSX.Element {
  const [query, setQuery] = createSignal("");
  const [current, setCurrent] = createSignal<string>();
  const menu = createMenu();
  const viewMenu = createMenu();
  let search!: HTMLInputElement;
  let page!: HTMLDivElement;

  const data = () => sync.services.hosts.payload;
  const all = createMemo(() => sections(data().hosts, data().groups, view().sort, lastConnected));
  const byId = createMemo(() => new Map(all().map((section) => [section.id, section])));
  const index = createMemo(() => indexHosts(all(), systemName));
  // Of a pasted ssh command only the address, so the saved host shows as well.
  const wanted = createMemo(() => { const text = query().trim(), found = splitAddress(text); return found ? `${found.username ? `${found.username}@` : ""}${found.hostname}` : text; });
  const scores = createMemo(() => filterHosts(wanted(), index()));
  const target = createMemo(() => parseTarget(query()));
  const best = createMemo(() => { const found = scores(); return found && !target() ? bestHost(found, all(), lastConnected) : undefined; });
  const shown = (id: string) => { const found = scores(); return !found || found.has(id); };
  const open = (section: Section) => scores() !== undefined || ![...section.parents.map((group) => group.id), section.id].some((id) => view().collapsed.includes(id));

  const running = createMemo(() => {
    const found = new Map<string, HubSession[]>();
    for (const session of activeSessions()) {
      const key = endpoint(session.target_host, session.target_port, session.target_user);
      found.get(key)?.push(session) ?? found.set(key, [session]);
    }
    return found;
  });
  const runningOn = (host: Host) => (host.protocol === "ssh" ? running().get(endpoint(host.hostname, host.port, host.username)) : undefined) ?? [];

  // One tab stop for the whole grid: the card used last, or the first one.
  const lists = createMemo(() => all().filter(open).map((section) => section.ids.filter(shown)));
  const stop = createMemo(() => { const flat = lists().flat(); const id = current(); return id && flat.includes(id) ? id : best()?.id ?? flat[0]; });
  const isStop = createSelector(stop);
  const isBest = createSelector(() => best()?.id);
  // The buttons of a card exist only while it is in use: they are half of its
  // elements, and with 500 hosts every dialog would have to restyle them all.
  const [hovered, setHovered] = createSignal<string>();
  const isHovered = createSelector(hovered);
  const isCurrent = createSelector(current);
  const onPointerOver = (event: PointerEvent) => {
    const target = event.target as Element;
    const id = target.closest<HTMLElement>("[data-host]")?.dataset.host;
    if (id) setHovered(id);
    // A tooltip only for text that does not fit.
    const cut = target.closest<HTMLElement>(".truncate");
    if (cut) cut.title = cut.scrollWidth > cut.clientWidth ? cut.textContent! : "";
  };
  const card = (id: string | undefined) => (id ? page.querySelector<HTMLElement>(`[data-host="${id}"] .host-main`) : null);
  const columns = () => {
    const grid = [...page.querySelectorAll<HTMLElement>(".host-grid")].find((node) => node.offsetParent !== null);
    return grid ? getComputedStyle(grid).gridTemplateColumns.split(" ").length : 1;
  };
  // The focus would fall off the page with a deleted host: give it to the next one.
  createEffect(on(lists, (now, before) => {
    const at = before?.flat().indexOf(current() ?? "") ?? -1;
    if (at < 0 || data().hosts.some((host) => host.id === current())) return;
    const left = now.flat();
    setTimeout(() => { if (document.activeElement === document.body && !overlay()) (card(left[Math.min(at, left.length - 1)]) ?? search).focus(); });
  }));
  /** Nothing matches: the text is a name, or the address of a host that is not here yet. */
  const nothing = () => sync.ready && scores()?.size === 0 && !target();
  const addTyped = () => { const text = query().trim(); addHost(splitAddress(text) ?? (/\s/.test(text) ? { name: text } : { hostname: text })); };
  const enter = () => {
    const to = target(), host = best();
    if (to) quickConnect(to);
    else if (host) connect(host);
    else if (nothing()) addTyped();
  };

  const onSearchKey = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    if (event.key === "Enter") { event.preventDefault(); enter(); }
    else if (event.key === "ArrowDown") { event.preventDefault(); card(best()?.id ?? lists().flat()[0])?.focus(); }
  };
  const onGridKey = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (/^(Arrow|Home$|End$)/.test(event.key)) {
      const id = (event.target as Element).closest<HTMLElement>("[data-host]")?.dataset.host;
      if (!id) return;
      event.preventDefault();
      const next = step(lists(), id, event.key as Arrow, columns());
      if (next === "above") search.focus();
      else card(next)?.focus();
    } else if ((event.key.length === 1 && event.key !== " " && !event.shiftKey) || event.key === "Backspace") search.focus(); // typing goes on filtering
  };
  // A moment later: the question that led here may still be closing.
  onMount(() => setTimeout(() => { if (hasKeyboard.matches && !overlay()) search.focus({ preventScroll: true }); }));
  createEffect(on(query, () => { page.scrollTop = 0; setCurrent(undefined); }, { defer: true }));

  // The row of running sessions comes from another request. Give it a moment, so
  // the hosts do not jump down when it arrives.
  const [waited, setWaited] = createSignal(false);
  const timer = setTimeout(() => setWaited(true), 700);
  onCleanup(() => clearTimeout(timer));
  const ready = () => sync.ready && (hubSessions.ready || hubSessions.error !== undefined || waited());

  const addHost = ({ left, ...draft }: Partial<Host> & { left?: string } = {}) => openOverlay({ kind: "host", draft, left });
  const openHostMenu = (event: MouseEvent, host: Host) => menu.open(event, () => loadMore().then((more) => more.hostMenu(host, runningOn(host))));
  const openGroupMenu = (event: MouseEvent, { group }: Section) => menu.open(event, () => loadMore().then((more) => more.groupMenu(group!)));

  const hostCard = (host: Host): JSX.Element => {
    const sessions = createMemo(() => runningOn(host).length);
    const ssh = host.protocol === "ssh";
    return (
      <div class="host-card" role="listitem" data-host={host.id} data-best={isBest(host.id) ? "" : undefined} data-desktop={ssh ? undefined : ""} hidden={!shown(host.id)}
        onContextMenu={(event) => openHostMenu(event, host)} onFocusIn={() => setCurrent(host.id)}>
        <button type="button" class="host-main" tabindex={isStop(host.id) ? 0 : -1} onClick={() => connect(host)}>
          <span class="host-tile"><OsTile os={hostOs(host)} /><Show when={sessions()}>{(count) => <span class="dot" data-tone="ok" role="img" aria-label={`${plural(count(), "session")} running`} title={`${plural(count(), "session")} running`} />}</Show></span>
          <span class="host-name truncate">{host.name}</span>
          <span class="host-side">
            <Show when={view().sort === "recent" && lastConnected(host)} fallback={<For each={host.tags}>{(tag) => <span class="badge">{tag}</span>}</For>}>
              {(time) => <span class="host-time">{ago(time(), clock())}</span>}
            </Show>
          </span>
          <span class="host-line">
            <span class="mono truncate">{ssh ? address(host) : host.hostname}</span>
            <Show when={!ssh}><span class="badge" title="Remote desktops open in the Portal desktop app.">Desktop app only</span></Show>
            <Show when={ssh && host.jump_host_id}><span class="badge" data-tone="warn" title="Portal Hub connects to this host directly. The jump host works in the desktop app only.">Skips jump host</span></Show>
          </span>
          <Show when={isBest(host.id)}><Kbd keys="↵" /></Show>
        </button>
        <Show when={touch.matches || isHovered(host.id) || isCurrent(host.id)}>
          <span class="host-actions">
            <Show when={!touch.matches}><IconButton icon="pencil" label={`Edit ${host.name}`} tabindex={isStop(host.id) ? 0 : -1} onClick={() => openOverlay({ kind: "host", host })} /></Show>
            <IconButton icon="more" label={`More for ${host.name}`} tabindex={isStop(host.id) ? 0 : -1} onClick={(event) => openHostMenu(event, host)} />
          </span>
        </Show>
      </div>
    );
  };

  return (
    <div class="page hosts" ref={page} onPointerOver={onPointerOver} onKeyDown={(event) => { if (event.target !== search) onGridKey(event); }}>
      <div class="page-inner">
        <PageHeader title="Hosts" search={<SearchField ref={(node) => { search = node; }} value={query()} onInput={setQuery} onKeyDown={onSearchKey} slash placeholder={narrow.matches ? "Host or user@host" : "Find a host or type user@hostname"} />}>
          <Show when={!sync.ready || data().hosts.length || data().groups.length}>
            <IconButton icon="sort" label="Sort and groups" aria-expanded={viewMenu.isOpen()} onClick={(event) => viewMenu.open(event, () => loadMore().then((more) => more.viewMenu()))} />
            <Button variant="primary" icon="plus" aria-label="New host" onClick={() => addHost()}><span class="wide">New host</span></Button>
          </Show>
        </PageHeader>

        <Show when={ready()} fallback={<Show when={sync.error && !sync.ready} fallback={<Loading />}><Failed message={sync.error!} /></Show>}>
          <Show when={target()}>
            {(to) => (
              <div class="quick">
                <button type="button" class="quick-main" onClick={() => quickConnect(to())}>
                  <span class="quick-icon"><Icon name="terminal" /></span>
                  <span class="lines">
                    <strong>Connect to <span class="mono">{address(to())}</span></strong>
                    <Show when={to().left}>{(left) => <span title={left()}>Left out: <span class="mono">{left()}</span></span>}</Show>
                  </span>
                  <Kbd keys="↵" />
                </button>
                <Button variant="ghost" icon="plus" aria-label="Save as host" onClick={() => addHost({ ...to(), name: to().hostname })}><span class="wide">Save as host</span></Button>
              </div>
            )}
          </Show>
          <Show when={!scores()}><RunningNow /></Show>
          <Show when={nothing()}><NoMatch query={wanted()} onAdd={addTyped} /></Show>
          <Show when={data().hosts.length || data().groups.length} fallback={<Show when={!query().trim()}><FirstRun onAdd={() => addHost()} /></Show>}>
            <For each={all().map((section) => section.id)}>
              {(id) => {
                const section = () => byId().get(id) ?? { id, parents: [], hosts: [], ids: [], total: 0 };
                const count = createMemo(() => (scores() ? section().ids.filter(shown).length : section().total));
                const visible = createMemo(() => (scores() ? count() > 0 : !section().parents.some((group) => view().collapsed.includes(group.id))));
                return (
                  <section class="host-section" hidden={!visible()} aria-label={section().group?.name ?? "Ungrouped"}>
                    <Show when={section().group} fallback={<Show when={data().groups.length || activeSessions().length}><div class="group-head"><h2 class="section-title">{data().groups.length ? "Ungrouped" : "Hosts"}<span class="group-count">{count()}</span></h2></div></Show>}>
                      {(group) => (
                        <div class="group-head" onContextMenu={(event) => openGroupMenu(event, section())}>
                          <h2><button type="button" class="section-title" aria-expanded={open(section())} disabled={scores() !== undefined} onClick={() => toggle(id)}>
                            <Icon name="chevron-right" size={14} />
                            <span class="truncate"><For each={section().parents}>{(parent) => <span class="group-parent">{parent.name} / </span>}</For>{group().name}</span>
                            <span class="group-count">{count()}</span>
                          </button></h2>
                          <span class="group-actions">
                            <IconButton icon="plus" class="small" label={`New host in ${group().name}`} onClick={() => addHost({ group_id: id })} />
                            <IconButton icon="more" class="small" label={`More for ${group().name}`} onClick={(event) => openGroupMenu(event, section())} />
                          </span>
                        </div>
                      )}
                    </Show>
                    <div class="host-grid" role="list" hidden={!open(section())}>
                      <For each={section().hosts} fallback={<Show when={!section().total}><p class="group-empty">No hosts in this group yet.</p></Show>}>{hostCard}</For>
                    </div>
                  </section>
                );
              }}
            </For>
          </Show>
        </Show>
      </div>
      {menu.view()}
      {viewMenu.view()}
    </div>
  );
}

/** One quiet row back into what is still running on the Hub. Newest first, so it keeps its order. */
function RunningNow(): JSX.Element {
  const list = createMemo(() => [...activeSessions()].sort((a, b) => b.created_at.localeCompare(a.created_at)));
  return (
    <Show when={list().length}>
      <section class="running" aria-label="Running now">
        <div class="group-head">
          <h2 class="section-title">Running now<span class="group-count">{list().length}</span></h2>
          <a class="running-all" href={hrefOf({ page: "sessions" })} onClick={(event) => { if (event.metaKey || event.ctrlKey || event.shiftKey) return; event.preventDefault(); go({ page: "sessions" }); }}>All sessions</a>
        </div>
        <div class="running-row">
          <For each={list().slice(0, 8)}>
            {(session) => (
              <button type="button" class="running-item" title={`${address(sessionTarget(session))}\nLast output ${ago(session.last_output_at ?? session.updated_at, clock())}`} onClick={() => openSession(session)}>
                <OsTile os={hostOs(sessionHost(session))} size={22} />
                <span class="truncate">{sessionName(session)}</span>
                <span class="running-time">{ago(session.last_output_at ?? session.updated_at, clock())}</span>
              </button>
            )}
          </For>
        </div>
      </section>
    </Show>
  );
}

const Loading = (): JSX.Element => (
  <div class="hosts-loading" role="status" aria-label="Loading your hosts">
    <div class="group-head"><span class="skeleton skeleton-title" /></div>
    <div class="host-grid"><For each={Array(8)}>{() => <span class="skeleton host-card" />}</For></div>
  </div>
);

function Failed(props: { message: string }): JSX.Element {
  const [busy, setBusy] = createSignal(false);
  return <EmptyState icon="alert" title="Can't load your hosts" actions={<Button variant="primary" icon="refresh" busy={busy()} onClick={() => { setBusy(true); void refresh().finally(() => setBusy(false)); }}>Try again</Button>}>{props.message}</EmptyState>;
}

const FirstRun = (props: { onAdd: () => void }): JSX.Element => (
  <div class="first-run">
    <EmptyState icon="server" title="Add your first host" actions={<Button variant="primary" icon="plus" onClick={() => props.onAdd()}>New host</Button>}>
      A host is a server you sign in to with SSH. To connect just once, type user@hostname above.
    </EmptyState>
    <p class="first-run-note"><Icon name="device" /><span>Using Portal on your computer? Turn on <strong>Hosts sync</strong> in its Settings under Portal Hub, and your hosts appear here.</span></p>
  </div>
);

const NoMatch = (props: { query: string; onAdd: () => void }): JSX.Element => (
  <EmptyState icon="search" title={`Nothing matches “${props.query}”`} actions={<Button variant="primary" icon="plus" onClick={() => props.onAdd()}>New host<Kbd keys="↵" /></Button>}>
    Add it as a host, or type user@hostname to connect just once.
  </EmptyState>
);
