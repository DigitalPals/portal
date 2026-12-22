import { createEffect, createMemo, For, onCleanup, onMount, type JSX } from "solid-js";
import { activeTab, tabs } from "../data/tabs";
import { currentTab } from "../lib/router";
import "../styles/terminal.css";
import { installBrowserKeys } from "./browserKeys";
import { connections, TerminalPane } from "./TerminalPane";

/** All open terminals, stacked. Only the one in front is visible; the others keep running. */
export default function TerminalDeck(): JSX.Element {
  let deck!: HTMLDivElement;
  // A fixed order: moving a tab must not move its terminal in the page, which would drop the focus.
  const panes = createMemo(() => [...tabs].sort((a, b) => (a.id < b.id ? -1 : 1)));

  onMount(() => {
    const listeners = new AbortController(), { signal } = listeners;
    const front = () => { if (document.visibilityState === "visible") connections.get(currentTab() ?? "")?.front(); };
    const wake = () => { if (document.visibilityState === "visible") for (const connection of connections.values()) connection.wake(); front(); };
    addEventListener("online", wake, { signal });
    addEventListener("pageshow", wake, { signal });
    addEventListener("focus", front, { signal });
    document.addEventListener("visibilitychange", wake, { signal });
    const beat = setInterval(() => { if (document.visibilityState === "visible") connections.get(currentTab() ?? "")?.beat(); }, 2500);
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

  // Typing without the focus anywhere goes to the terminal in front.
  createEffect(() => {
    const id = currentTab();
    if (!id) return;
    const onKey = (event: KeyboardEvent) => {
      if (document.activeElement === document.body && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
        deck.querySelector<HTMLTextAreaElement>(".term:not([hidden]) .xterm-helper-textarea")?.focus();
      }
    };
    addEventListener("keydown", onKey);
    onCleanup(() => removeEventListener("keydown", onKey));
  });

  return <div class="term-deck" ref={deck} hidden={currentTab() === undefined}><For each={panes()}>{(tab) => <TerminalPane tab={tab} />}</For></div>;
}
