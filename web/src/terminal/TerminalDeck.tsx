import { createEffect, createMemo, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import { changeSplit, splitOf } from "../data/splits";
import { activeTab, shownTabs, tabs } from "../data/tabs";
import { currentTab } from "../lib/router";
import { boxes, cover, EVEN, lines, type Line } from "../lib/split";
import "../styles/terminal.css";
import { setRoom } from "../ui/toast";
import { installBrowserKeys } from "./browserKeys";
import { roomOverTerminals } from "./room";
import { connections, TerminalPane } from "./TerminalPane";

setRoom(roomOverTerminals);

/** All open terminals, stacked. Those on screen share the space; the others keep running behind them. */
export default function TerminalDeck(): JSX.Element {
  let deck!: HTMLDivElement;
  // A fixed order: moving a tab must not move its terminal in the page, which would drop the focus.
  const panes = createMemo(() => [...tabs].sort((a, b) => (a.id < b.id ? -1 : 1)));
  const split = () => splitOf(activeTab());
  const places = createMemo(() => { const all = boxes(shownTabs().length, split()); return new Map(shownTabs().map((id, at) => [id, all[at]!])); });
  const onScreen = () => shownTabs().flatMap((id) => connections.get(id) ?? []);

  onMount(() => {
    const listeners = new AbortController(), { signal } = listeners;
    const front = () => { if (document.visibilityState === "visible") for (const connection of onScreen()) connection.front(); };
    const wake = () => { if (document.visibilityState === "visible") for (const connection of connections.values()) connection.wake(); front(); };
    addEventListener("online", wake, { signal });
    addEventListener("pageshow", wake, { signal });
    addEventListener("focus", front, { signal });
    document.addEventListener("visibilitychange", wake, { signal });
    const beat = setInterval(() => { if (document.visibilityState === "visible") for (const connection of onScreen()) connection.beat(); }, 2500);
    const stopKeys = installBrowserKeys(() => activeTab()?.status === "connected" && document.activeElement?.closest(".term-screen") != null);

    // iOS lays its keyboard over the page instead of making the page smaller.
    const view = window.visualViewport;
    const keyboard = () => {
      const covered = deck.parentElement!.getBoundingClientRect().bottom - (view!.offsetTop + view!.height);
      deck.style.bottom = view!.scale === 1 && covered > 1 ? `${Math.round(covered)}px` : "";
      // It also slides the page up to show the text field, which hides the tabs.
      if (view!.offsetTop > 0 && deck.contains(document.activeElement)) scrollTo(0, 0);
    };
    view?.addEventListener("resize", keyboard, { signal });
    view?.addEventListener("scroll", keyboard, { signal });
    onCleanup(() => { listeners.abort(); clearInterval(beat); stopKeys(); });
  });

  // Typing without the focus anywhere goes to the terminal in use.
  createEffect(() => {
    const id = currentTab();
    if (!id) return;
    const onKey = (event: KeyboardEvent) => {
      if (document.activeElement === document.body && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
        deck.querySelector<HTMLTextAreaElement>(`#panel-${CSS.escape(id)} .xterm-helper-textarea`)?.focus();
      }
    };
    addEventListener("keydown", onKey);
    onCleanup(() => removeEventListener("keydown", onKey));
  });

  return (
    <div class="term-deck" ref={deck} hidden={currentTab() === undefined} data-split={shownTabs().length > 1 ? "" : undefined}>
      <For each={panes()}>{(tab) => <TerminalPane tab={tab} place={places().get(tab.id)} />}</For>
      <For each={["x", "y"] as const}>
        {(axis) => <Show when={lines(shownTabs().length, split()).find((line) => line.axis === axis)}>{(line) => <Divider line={line()} deck={() => deck} />}</Show>}
      </For>
    </div>
  );
}

/** Drag it, move it with the arrow keys, or double-click it to make both sides equal. */
function Divider(props: { line: Line; deck: () => HTMLElement }): JSX.Element {
  const { axis } = props.line, upright = axis === "x";
  const move = (part: number) => { const tab = activeTab(); if (tab) changeSplit(tab, { [axis]: part }); };
  const now = () => splitOf(activeTab())[axis];
  return (
    <div class="term-divider" data-axis={axis} style={cover(props.line.box)}
      role="separator" tabindex={0} aria-label={upright ? "Width of the terminals" : "Height of the terminals"} aria-orientation={upright ? "vertical" : "horizontal"}
      aria-valuemin={15} aria-valuemax={85} aria-valuenow={Math.round(now() * 100)}
      onPointerDown={(event) => { if (event.button === 0) { event.currentTarget.setPointerCapture(event.pointerId); event.preventDefault(); } }}
      onPointerMove={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const box = props.deck().getBoundingClientRect();
        move(upright ? (event.clientX - box.left) / box.width : (event.clientY - box.top) / box.height);
      }}
      onDblClick={() => move(EVEN[axis])}
      onKeyDown={(event) => {
        const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
        if (!step || upright !== /Left|Right/.test(event.key)) return;
        event.preventDefault();
        move(now() + step * 0.02);
      }} />
  );
}
