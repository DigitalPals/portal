import { createMemo, createSignal, For, Show, type JSX } from "solid-js";
import type { Host, Snippet } from "../api/types";
import { connectAll } from "../data/connect";
import { findHost } from "../data/hosts";
import { tabName } from "../data/names";
import { plain } from "../data/patch";
import { deleteSnippet, newSnippet, restoreSnippet } from "../data/snippets";
import { refresh, sync } from "../data/sync";
import { recentTab, type Tab } from "../data/tabs";
import { matches } from "../lib/details";
import { focusBeside, moveBetweenCards } from "../lib/arrows";
import { go } from "../lib/router";
import { byName, plural } from "../lib/text";
import { report } from "../shell/actions";
import { HostPicker, sshHosts } from "../shell/HostPicker";
import { openOverlay } from "../shell/overlays";
import { terminal } from "../terminal/registry";
import { Button, createMenu, Dialog, EmptyState, Icon, IconButton, PageHeader, SearchField, toast, type MenuItem } from "../ui";
import "../styles/snippets.css";

const targets = (snippet: Snippet): Host[] => snippet.host_ids.map(findHost).filter((host): host is Host => host?.protocol === "ssh");
const create = () => openOverlay({ kind: "snippet" });

export default function Snippets(): JSX.Element {
  const [query, setQuery] = createSignal("");
  const [choosing, setChoosing] = createSignal<Snippet>();
  const all = createMemo(() => sync.services.snippets.payload.snippets.toSorted(byName));
  const shown = createMemo(() => all().filter((snippet) =>
    matches(query(), snippet.name, snippet.command, snippet.description, ...snippet.tags, ...targets(snippet).map((host) => host.name))));
  let search: HTMLInputElement | undefined;
  let grid: HTMLDivElement | undefined;

  return (
    <div class="page">
      <div class="page-inner">
        <PageHeader title="Snippets" search={<Show when={!sync.ready || all().length > 0}>
          <SearchField value={query()} onInput={setQuery} placeholder="Search snippets" slash ref={(node) => { search = node; }}
            onKeyDown={(event) => { if (event.key === "ArrowDown") { event.preventDefault(); grid?.querySelector<HTMLElement>(".snippet-open")?.focus(); } }} />
        </Show>}>
          <Show when={!sync.ready || all().length > 0}><Button variant="primary" icon="plus" aria-label="New snippet" onClick={create}><span class="wide">New snippet</span></Button></Show>
        </PageHeader>
        <Show when={sync.ready} fallback={
          <Show when={sync.error} fallback={<div class="snippet-grid loading" aria-busy="true"><For each={[0, 1, 2]}>{() => <div class="skeleton snippet-skeleton" />}</For></div>}>
            <EmptyState icon="alert" title="Can't load your snippets" actions={<Button icon="refresh" onClick={() => void refresh()}>Try again</Button>}>{sync.error}</EmptyState>
          </Show>
        }>
          <Show when={all().length > 0} fallback={
            <EmptyState icon="code" title="No snippets yet" actions={<Button variant="primary" icon="plus" onClick={create}>New snippet</Button>}>
              Save a command you type often. Run it in an open terminal, or on several hosts at once.
            </EmptyState>
          }>
            <Show when={shown().length > 0} fallback={
              <EmptyState icon="search" title="No snippet matches" actions={<Button onClick={() => { setQuery(""); search?.focus(); }}>Clear search</Button>}>Nothing has "{query().trim()}" in its name, command, tags or hosts.</EmptyState>
            }>
              <div class="snippet-grid" ref={grid} onKeyDown={(event) => moveBetweenCards(event, ".snippet-open", () => search?.focus())}>
                <For each={shown()}>{(snippet) => <SnippetCard snippet={snippet} onChoose={() => setChoosing(snippet)} onTag={(tag) => setQuery(query() === tag ? "" : tag)} />}</For>
              </div>
            </Show>
          </Show>
        </Show>
      </div>
      <Show when={choosing()}>{(snippet) => <RunDialog snippet={snippet()} onClose={() => setChoosing(undefined)} />}</Show>
    </div>
  );
}

/** The tab in front of the user before this page, when its shell can take a command now. */
const readyTab = (): Tab | undefined => { const tab = recentTab(); return tab?.status === "connected" && terminal(tab.id) ? tab : undefined; };

function type(tab: Tab, command: string, run: boolean): void {
  const handle = terminal(tab.id);
  if (!handle) return toast(`${tabName(tab)} is not connected.`, { kind: "error" });
  go({ tab: tab.id });
  // Pasted, so a shell takes several lines as one piece.
  handle.paste(command, { run });
  handle.focus();
}

function SnippetCard(props: { snippet: Snippet; onChoose: () => void; onTag: (tag: string) => void }): JSX.Element {
  let card!: HTMLElement;
  const run = createMenu();
  const more = createMenu();
  const hosts = createMemo(() => targets(props.snippet));
  const edit = () => openOverlay({ kind: "snippet", snippet: props.snippet });
  const copy = () => report(navigator.clipboard.writeText(props.snippet.command).then(() => toast("Copied the command", { kind: "ok" })));
  const remove = () => {
    const kept = plain(props.snippet), moveOn = focusBeside(card, ".snippet-open");
    report(deleteSnippet(kept.id));
    moveOn();
    toast(`Deleted ${kept.name}`, { action: { label: "Undo", run: () => report(restoreSnippet(kept)) } });
  };
  const start = (event: MouseEvent) => {
    const tab = readyTab();
    const items: MenuItem[] = [];
    if (tab) items.push({ label: `In ${tabName(tab)}, the current tab`, icon: "terminal", onSelect: () => type(tab, props.snippet.command, true) });
    if (hosts().length) {
      items.push({ label: hosts().length === 1 ? `On ${hosts()[0]!.name}, in a new tab` : `On its ${hosts().length} target hosts`, icon: "server", onSelect: () => connectAll(hosts(), props.snippet.command) });
    }
    if (!items.length) return props.onChoose();
    items.push({ label: "On other hosts…", icon: "search", onSelect: props.onChoose });
    if (tab) items.push("separator", { label: `Paste into ${tabName(tab)}, don't run`, icon: "clipboard", onSelect: () => type(tab, props.snippet.command, false) });
    run.open(event, items);
  };
  const items = (): MenuItem[] => [
    { label: "Edit", icon: "pencil", onSelect: edit },
    { label: "Copy command", icon: "copy", onSelect: copy },
    { label: "Duplicate", icon: "plus", onSelect: () => openOverlay({ kind: "snippet", snippet: newSnippet({ ...plain(props.snippet), id: crypto.randomUUID(), name: `${props.snippet.name} copy` }) }) },
    "separator",
    { label: "Delete", icon: "trash", danger: true, onSelect: remove },
  ];

  return (
    <article class="snippet" ref={card} aria-label={props.snippet.name} onContextMenu={(event) => more.open(event, items())}>
      <header class="snippet-head">
        <div class="lines">
          <button type="button" class="snippet-open" title={props.snippet.name} onClick={edit}>{props.snippet.name}</button>
          <Show when={props.snippet.description}><span title={props.snippet.description}>{props.snippet.description}</span></Show>
        </div>
        <IconButton icon="more" label="More" class="snippet-more" aria-expanded={more.isOpen()} onClick={(event) => more.open(event, items())} />
      </header>
      <div class="snippet-command">
        <code>{props.snippet.command}</code>
        {/* The keyboard finds these two in the menu and the search field. */}
        <IconButton icon="copy" label="Copy command" tabindex={-1} onClick={copy} />
      </div>
      <footer class="snippet-foot">
        <span class="snippet-meta" title={props.snippet.tags.join(", ") || undefined}>
          <Show when={hosts().length > 0}>
            <span class="snippet-hosts" title={hosts().map((host) => host.name).join(", ")}><Icon name="server" size={13} />{hosts().length === 1 ? hosts()[0]!.name : plural(hosts().length, "host")}</span>
          </Show>
          <For each={props.snippet.tags}>{(tag) => <button type="button" class="badge snippet-tag" tabindex={-1} title={`Show snippets with ${tag}`} onClick={() => props.onTag(tag)}>{tag}</button>}</For>
        </span>
        <Button icon="play" class="snippet-run" aria-haspopup="menu" aria-expanded={run.isOpen()} aria-label={`Run ${props.snippet.name}`} onClick={start}>Run</Button>
      </footer>
      {run.view()}
      {more.view()}
    </article>
  );
}

function RunDialog(props: { snippet: Snippet; onClose: () => void }): JSX.Element {
  const [ids, setIds] = createSignal(targets(props.snippet).map((host) => host.id));
  const chosen = () => sshHosts().filter((host) => ids().includes(host.id));
  const run = () => { const hosts = chosen(), command = props.snippet.command; if (!hosts.length) return; props.onClose(); connectAll(hosts, command); };
  return (
    <Dialog title={`Run ${props.snippet.name}`} width={520} onClose={props.onClose} onSubmit={run}
      description="Every host opens in its own tab and runs the command once."
      footer={<>
        <Button onClick={props.onClose}>Cancel</Button>
        <Button type="submit" variant="primary" icon="play" disabled={!chosen().length}>{chosen().length ? `Run on ${plural(chosen().length, "host")}` : "Run"}</Button>
      </>}>
      <div class="stack" onKeyDown={(event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); run(); } }}>
        <div class="snippet-command"><code>{props.snippet.command}</code></div>
        <HostPicker label="Hosts" selected={ids()} onChange={setIds} autofocus />
      </div>
    </Dialog>
  );
}
