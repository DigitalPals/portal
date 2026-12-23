import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type Component, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import { hostOs } from "../data/hosts";
import { tabName, tabTitle } from "../data/names";
import { allSessions, markOf, type Mark } from "../data/sessions";
import { online, sync, unsaved } from "../data/sync";
import { activeTab, canSplit, closeTab, hostOf, mayJoin, moveTab, recentTab, shownTabs, tabs, type Tab } from "../data/tabs";
import { currentTab, go } from "../lib/router";
import { plural } from "../lib/text";
import { terminal } from "../terminal/registry";
import { IconButton } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { didNotOpen, whenIdle } from "../ui/late";
import { createMenu } from "../ui/Menu";
import { OsTile } from "../ui/os";
import { toast } from "../ui/toast";
import { askToEnd } from "./actions";
import { openOverlay } from "./overlays";

const loadMore = () => import("./more");

/** The dot on a tab, and what a screen reader says instead. */
const STATE: Partial<Record<Tab["status"], Mark>> = {
  connecting: ["warn", "connecting"], reconnecting: ["warn", "reconnecting"], verify: ["warn", "has a question"], failed: ["danger", "not connected"], ended: ["", "ended"],
};
const stateOf = (tab: Tab): Mark | undefined => STATE[tab.status] ?? markOf(allSessions.list.find((session) => session.session_id === tab.id)) ?? (tab.unseen ? ["ok", "new output"] : undefined);

/** The tab whose name is being edited in place, and the field for it. */
const [renaming, setRenaming] = createSignal<{ id: string; Field: Component<{ tab: Tab }> }>();
export { setRenaming };
const isRenaming = (tab: Tab) => renaming()?.id === tab.id;

/** Close with a word on what happens to the shell, and a way to end it. */
export function closeTabWithNotice(tab: Tab): void {
  const { id, status } = tab, name = tabName(tab);
  closeTab(id);
  if (status === "connected" || status === "reconnecting") toast(`${name} keeps running.`, { action: { label: "End session", run: () => askToEnd(id, name), leads: true } });
}

/** Which terminal goes beside this one? */
export function askBeside(tab: Tab): void {
  if (mayJoin(tab)) openOverlay({ kind: "palette", scope: { ask: "beside", tab, at: { tab: tab.id, direction: "row" } } });
  else toast("There is no room for a fifth terminal.");
}

/** Tabs that are on screen together look like one, with a line between them. */
function joins(tab: Tab, at: number): string | undefined {
  const same = (other: Tab | undefined) => canSplit() && tab.group !== undefined && other?.group === tab.group;
  return [same(tabs[at - 1]) && "left", same(tabs[at + 1]) && "right"].filter(Boolean).join(" ") || undefined;
}

export function TabBar(): JSX.Element {
  const menu = createMenu();
  const [dragging, setDragging] = createSignal<string>();
  // One tab stop: the tab with the focus, else the one used last.
  const [focused, setFocused] = createSignal<string>();
  const stop = () => focused() ?? recentTab()?.id;
  let strip!: HTMLDivElement;
  onMount(() => whenIdle(() => void loadMore().catch(() => {})));
  const focusTab = (at: number) => (strip.children[at] as HTMLElement | undefined)?.focus();
  const reveal = () => strip.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  createEffect(on(currentTab, reveal));
  // Also after turning a phone.
  onMount(() => { const size = new ResizeObserver(reveal); size.observe(strip); onCleanup(() => size.disconnect()); });

  const onTabKey = (event: KeyboardEvent, tab: Tab) => {
    if (event.target !== event.currentTarget) return;
    const at = tabs.findIndex((item) => item.id === tab.id);
    const side = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (event.key === "Enter" || event.key === " ") go({ tab: tab.id });
    else if (event.key === "Home" || event.key === "End") focusTab(event.key === "Home" ? 0 : tabs.length - 1);
    else if (event.key === "Delete") {
      const front = currentTab() === tab.id;
      closeTabWithNotice(tab);
      // The next terminal takes the focus itself; behind it the focus stays in the bar.
      if (!front) focusTab(Math.min(at, tabs.length - 1));
    } else if (side && event.ctrlKey && event.shiftKey) {
      if (tabs[at + side]) moveTab(tab.id, at + side);
      (event.currentTarget as HTMLElement).focus();
    } else if (side) focusTab(at + side);
    else return;
    event.preventDefault();
  };
  const onPointerDown = (event: PointerEvent & { currentTarget: HTMLElement }, tab: Tab) => {
    if (event.button !== 0 || event.pointerType === "touch" || isRenaming(tab) || (event.target as Element).closest(".tab-close")) return;
    go({ tab: tab.id });
    const node = event.currentTarget;
    void loadMore().then(({ dragTab, dropBeside }) =>
      dragTab(event, node, strip, (active) => setDragging(active ? tab.id : undefined), (to) => moveTab(tab.id, to), canSplit() ? dropBeside(tab) : undefined));
  };

  return (
    <header class="tabbar">
      {/* On a phone the terminal takes the place of the navigation. */}
      <IconButton icon="chevron-left" class="tab-home" label="Back to hosts" onClick={() => go({ page: "hosts" })} />
      <div class="tabs" role="tablist" aria-label="Open sessions" ref={strip} data-sorting={dragging() ? "" : undefined} onFocusOut={() => setFocused(undefined)}
        onWheel={(event) => { if (!event.deltaX && strip.scrollWidth > strip.clientWidth) strip.scrollLeft += event.deltaY; }}>
        <For each={tabs}>
          {(tab, at) => (
            <div class="tab" role="tab" data-tab={tab.id} data-joins={joins(tab, at())} id={`tab-${tab.id}`} aria-controls={`panel-${tab.id}`} aria-selected={currentTab() === tab.id} tabindex={stop() === tab.id ? 0 : -1}
              aria-label={[tabTitle(tab), stateOf(tab)?.[1]].filter(Boolean).join(", ")} aria-keyshortcuts="Delete"
              title={isRenaming(tab) || dragging() ? undefined : `${tabTitle(tab)}\n${tab.target.username}@${tab.target.hostname}`}
              data-dragging={dragging() === tab.id ? "" : undefined} data-shown={shownTabs().length > 1 && shownTabs().includes(tab.id) ? "" : undefined}
              onFocusIn={() => setFocused(tab.id)}
              onPointerDown={(event) => onPointerDown(event, tab)}
              onClick={() => { if (currentTab() !== tab.id && tabs.some((item) => item.id === tab.id)) go({ tab: tab.id }); }}
              onDblClick={(event) => { if (tab.status === "connected" && !(event.target as Element).closest(".tab-close")) loadMore().then((more) => more.renameTab(tab)).catch(didNotOpen); }}
              onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); closeTabWithNotice(tab); } }}
              onKeyDown={(event) => onTabKey(event, tab)}
              onContextMenu={(event) => menu.open(event, () => loadMore().then((more) => more.tabMenu(tab)))}>
              <span class="tab-mark">
                <OsTile os={hostOs(hostOf(tab))} size={18} />
                <Show when={stateOf(tab)}>{(state) => <span class="dot" data-tone={state()[0]} data-sign={state()[2]} />}</Show>
              </span>
              <Show when={isRenaming(tab) && renaming()} fallback={<span class="tab-title">{tabTitle(tab)}</span>}>{(field) => <Dynamic component={field().Field} tab={tab} />}</Show>
              {/* For the pointer. A tab holds no button for others: they have Delete and the menu. */}
              <span class="icon-btn small tab-close" title={`Close ${tabName(tab)}`} onClick={(event) => { event.stopPropagation(); closeTabWithNotice(tab); }}><Icon name="x" /></span>
            </div>
          )}
        </For>
      </div>
      <IconButton icon="plus" label="New session" onClick={() => openOverlay({ kind: "palette", scope: { ask: "connect" } })} />
      <HubState />
      <Show when={activeTab()}>{(tab) => <TerminalActions tab={tab()} />}</Show>
      {menu.view()}
    </header>
  );
}

/**
 * Says that the server is away or slow, and what is not saved yet. Quiet for the first two
 * seconds, and in room that is always there, so nothing flashes or moves.
 */
function HubState(): JSX.Element {
  const [late, setLate] = createSignal(false);
  createEffect(on(createMemo(() => sync.ready && (!online() || unsaved() > 0)), (waiting) => {
    if (!waiting) return setLate(false);
    const timer = setTimeout(() => setLate(true), 2000);
    onCleanup(() => clearTimeout(timer));
  }));
  const text = () => `${online() ? "Waiting for" : "Reconnecting to"} Portal${unsaved() ? `. ${plural(unsaved(), "change waits", "changes wait")}.` : ""}`;
  return (
    <span class="sync-state" role="status">
      <Show when={late()}><span class="banner" title={text()}><span class="dot" data-tone="warn" /><span class="banner-text">{text()}</span></span></Show>
    </span>
  );
}

function TerminalActions(props: { tab: Tab }): JSX.Element {
  const menu = createMenu();
  return (
    <div class="row terminal-actions">
      <IconButton icon="search" class="wide" label="Find in terminal" onClick={() => terminal(props.tab.id)?.openSearch()} />
      <IconButton icon="code" class="wide" label="Insert a snippet" onClick={() => openOverlay({ kind: "palette", scope: { ask: "insert" } })} />
      <IconButton icon="folder" class="wide" label="Files" disabled={props.tab.status !== "connected"} onClick={() => openOverlay({ kind: "files", tab: props.tab })} />
      <Show when={canSplit()}>
        <IconButton icon="columns" class="wide" label="Open another terminal beside this one" onClick={() => askBeside(props.tab)} />
      </Show>
      <IconButton icon="more" label="Session menu" aria-expanded={menu.isOpen()} onClick={(event) => menu.open(event, () => loadMore().then((more) => more.sessionMenu(props.tab)))} />
      {menu.view()}
    </div>
  );
}
