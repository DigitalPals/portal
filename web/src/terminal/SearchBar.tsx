import { SearchAddon, type ISearchOptions } from "@xterm/addon-search";
import type { Terminal } from "@xterm/xterm";
import { createEffect, createSignal, on, onCleanup, onMount, type JSX } from "solid-js";
import { theme } from "../data/prefs";
import { IconButton } from "../ui/controls";

const LIMIT = 2000;

/** Find in the whole scrollback. Loaded when it is first opened. */
export default function SearchBar(props: { term: Terminal; onClose: () => void; ref: (focus: () => void) => void }): JSX.Element {
  const search = new SearchAddon({ highlightLimit: LIMIT });
  const [text, setText] = createSignal(props.term.getSelection().split("\n")[0]!.slice(0, 200));
  const [exact, setExact] = createSignal(false);
  const [found, setFound] = createSignal({ resultIndex: -1, resultCount: 0 });
  let input!: HTMLInputElement;

  const options = (incremental = false): ISearchOptions => {
    const [accent, warn] = [theme().accent, theme().ansi.split(" ")[3]!];
    return {
      caseSensitive: exact(), incremental,
      decorations: { matchBackground: mix(warn, theme().bg, 0.34), activeMatchBackground: mix(accent, theme().bg, 0.6), activeMatchBorder: accent, matchOverviewRuler: warn, activeMatchColorOverviewRuler: accent },
    };
  };
  // Newest output first, like the search of a shell.
  const go = (step: 1 | -1, incremental = false) => {
    if (!text()) { search.clearDecorations(); props.term.clearSelection(); setFound({ resultIndex: -1, resultCount: 0 }); return; }
    if (step === 1) search.findNext(text(), options()); else search.findPrevious(text(), options(incremental));
  };
  const count = () => {
    const { resultIndex, resultCount } = found();
    if (!text()) return "";
    if (!resultCount) return "No matches";
    const total = resultCount >= LIMIT ? `${LIMIT}+` : resultCount;
    return resultIndex < 0 ? `${total}` : `${resultIndex + 1} of ${total}`;
  };

  onMount(() => {
    props.term.loadAddon(search);
    const listener = search.onDidChangeResults(setFound);
    const focus = () => { input.focus(); input.select(); };
    props.ref(focus);
    focus();
    go(-1);
    onCleanup(() => { listener.dispose(); search.dispose(); });
  });
  createEffect(on(exact, () => go(-1, true), { defer: true }));

  return (
    <div class="term-find" role="search" onKeyDown={(event) => {
      event.stopPropagation();
      if (event.key === "Escape") { event.preventDefault(); props.onClose(); }
      else if (event.key === "Enter" && event.target === input) { event.preventDefault(); go(event.shiftKey ? 1 : -1); }
    }}>
      <input ref={input} type="text" aria-label="Find in terminal" placeholder="Find" spellcheck={false} autocomplete="off" autocapitalize="off"
        value={text()} onInput={(event) => { setText(event.currentTarget.value); go(-1, true); }} />
      <span class="term-find-count" role="status">{count()}</span>
      <button type="button" class="icon-btn small" aria-label="Match case" title="Match case" aria-pressed={exact()} onClick={() => setExact(!exact())}>Aa</button>
      <IconButton icon="chevron-down" class="small up" label="Previous match (Enter)" onClick={() => go(-1)} />
      <IconButton icon="chevron-down" class="small" label="Next match (Shift+Enter)" onClick={() => go(1)} />
      <IconButton icon="x" class="small" label="Close (Escape)" onClick={() => props.onClose()} />
    </div>
  );
}

/** xterm.js wants opaque #rrggbb colours for its marks. */
function mix(front: string, back: string, part: number): string {
  const channel = (at: number) => Math.round(parseInt(front.slice(at, at + 2), 16) * part + parseInt(back.slice(at, at + 2), 16) * (1 - part));
  return "#" + [1, 3, 5].map((at) => channel(at).toString(16).padStart(2, "0")).join("");
}
