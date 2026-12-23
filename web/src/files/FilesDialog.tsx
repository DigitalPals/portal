import { batch, createEffect, createMemo, createSignal, createUniqueId, For, Match, on, onCleanup, onMount, Show, Switch as Choose, type JSX } from "solid-js";
import { look, makeFolder } from "../api/files";
import { ApiError } from "../api/http";
import type { FileItem, FolderPlace } from "../api/types";
import { tabName } from "../data/names";
import { clock } from "../data/sessions";
import type { Tab } from "../data/tabs";
import { day, plural } from "../lib/text";
import { ago, errorText, readStorage, writeStorage } from "../lib/util";
import { terminal } from "../terminal/registry";
import { Button, createMenu, Dialog, EmptyState, Icon, IconButton, RenameInput, Spinner, Switch, toast, type MenuItem } from "../ui";
import { filesFrom } from "./drop";
import { crumbs, fileSize, filtered, hostName, isFile, isFolder, join, sorted, visible } from "./paths";
import { shellFolder } from "./shell";
import Transfers from "./Transfers";
import { arrived, startUpload, typePaths } from "./transfers";
import { startDownload } from "./visit";
import "../styles/files.css";

const HIDDEN = "portal.files.hidden";
const MONTH = 30 * 86_400_000;
const touch = matchMedia("(pointer: coarse)").matches;
const narrow = matchMedia("(max-width: 720px)");
/** Rows that are there above and below the ones on screen. */
const SPARE = 8;

/** Look around on a host, upload and download. `files` wait to be uploaded; `path` is a folder or a file to start at. */
export function FilesDialog(props: { tab: Tab; files?: File[]; path?: string; onClose: () => void }): JSX.Element {
  const { tab } = props, { id } = tab, list = createUniqueId();
  const [place, setPlace] = createSignal<FolderPlace>();
  const [problem, setProblem] = createSignal<{ path: string; text: string; code?: string; again: () => void }>();
  const [busy, setBusy] = createSignal(true);
  /** The first folder is on its way, or did not open. */
  const arriving = () => !place() && busy(), failed = () => !place() && !busy();
  const [query, setQuery] = createSignal("");
  const [hidden, setHidden] = createSignal(readStorage(localStorage, HIDDEN, false));
  const [cursor, setCursor] = createSignal(-1);
  const [naming, setNaming] = createSignal(false);
  /** Files that the browser is about to fetch. */
  const [fetching, setFetching] = createSignal<FileItem[]>([]);
  const [waiting, setWaiting] = createSignal<File[]>(props.files ?? []);
  /** Those of them that the folder has already. The owner has to say what happens then. */
  /** Names of waiting files that are in this folder already. `link`: one of them is a link, which nothing replaces. */
  const [taken, setTaken] = createSignal<{ names: string[]; link: boolean }>();
  const [dropping, setDropping] = createSignal(false);
  const menu = createMenu();
  let filter!: HTMLInputElement, rows!: HTMLDivElement, trail: HTMLElement | undefined, picker!: HTMLInputElement;

  /** Back to the terminal, to go on typing there. Not on a phone, where that would open the keyboard. */
  const close = () => { props.onClose(); if (!touch) terminal(id)?.focus(); };

  // Going somewhere

  let going: AbortController | undefined, retry: ReturnType<typeof setTimeout> | undefined;
  /** The folder on screen, or the one that is on its way there. */
  let goal: string | undefined;
  /** Go to a folder, or to the one of a file. `select` is a name in it that gets the cursor. */
  async function open(path: string, select?: string, byKey = false): Promise<void> {
    going?.abort();
    clearTimeout(retry);
    const { signal } = (going = new AbortController());
    goal = path;
    setBusy(true);
    try {
      let next = await look(id, path, { shell: shellFolder(id), signal });
      if ("file" in next) {
        select = next.file.name;
        next = await look(id, next.parent!, { signal }) as FolderPlace;
      }
      goal = next.path;
      const same = next.path === place()?.path, current = same ? shown()[cursor()]?.name : undefined;
      batch(() => {
        setPlace(next as FolderPlace);
        setProblem(undefined);
        if (!same) { setQuery(""); setNaming(false); setTaken(undefined); }
      });
      if (!same) rows.scrollTop = 0;
      const find = (name: string | undefined) => (name === undefined ? -1 : shown().findIndex((item) => item.name === name));
      if (find(select) >= 0) move(find(select));
      else setCursor(same ? find(current) : byKey && shown().length ? 0 : -1);
      // The part of the path that was clicked is gone, and the keyboard with it.
      if (!touch && !document.activeElement?.closest("dialog")) filter.focus();
    } catch (error) {
      if (signal.aborted) return;
      goal = place()?.path;
      const code = error instanceof ApiError ? error.code : undefined, again = () => void open(path, select);
      setProblem({ path, text: errorText(error), code, again });
      // Somebody may be typing the password in the terminal right now, or is about to.
      if (code === "sign-in") retry = setTimeout(again, 2000);
    }
    if (going.signal === signal) setBusy(false);
  }
  onMount(() => void open(props.path ?? ""));
  onCleanup(() => { going?.abort(); clearTimeout(retry); });
  const up = (byKey = false) => { const at = place(); if (at?.parent) void open(at.parent, at.path.slice(at.path.lastIndexOf("/") + 1), byKey); };
  const pathOf = (item: FileItem) => join(place()!.path, item.name);
  createEffect(on(arrived, (file) => { if (file && file.session === id && file.folder === goal) void open(file.folder); }, { defer: true }));
  createEffect(on(place, () => { if (trail) trail.scrollLeft = trail.scrollWidth; }));

  // The list. Only the rows on screen are in the page, so that a folder with thousands of files stays quick.

  const items = createMemo(() => sorted(place()?.entries ?? []));
  const shown = createMemo(() => filtered(items(), query(), hidden()));
  const concealed = createMemo(() => (hidden() || query() ? 0 : items().length - shown().length));
  const [height, setHeight] = createSignal(36);
  const [view, setView] = createSignal({ top: 0, height: 0 });
  const measure = () => setView({ top: rows.scrollTop, height: rows.clientHeight });
  const first = createMemo(() => Math.max(0, Math.floor(view().top / height()) - SPARE));
  const part = createMemo(() => shown().slice(first(), Math.ceil((view().top + view().height) / height()) + SPARE));
  onMount(() => {
    const listeners = new AbortController(), { signal } = listeners;
    const turn = () => setHeight(narrow.matches ? 56 : 36);
    turn();
    narrow.addEventListener("change", turn, { signal });
    const size = new ResizeObserver(measure);
    size.observe(rows);
    // A file that lands beside the dialog must not take the place of the page.
    const over = (event: DragEvent) => { if (event.dataTransfer?.types.includes("Files")) { event.preventDefault(); setDropping(true); } };
    addEventListener("dragover", over, { signal });
    addEventListener("dragleave", (event) => { if (!event.relatedTarget) setDropping(false); }, { signal });
    addEventListener("drop", (event) => {
      setDropping(false);
      // The drop on the terminal that opened this dialog still passes here.
      if (event.defaultPrevented) return;
      event.preventDefault();
      add(filesFrom(event.dataTransfer));
    }, { signal });
    onCleanup(() => { listeners.abort(); size.disconnect(); });
  });

  function move(to: number): void {
    const at = Math.max(0, Math.min(shown().length - 1, to)), top = at * height();
    setCursor(shown().length ? at : -1);
    if (top < rows.scrollTop) rows.scrollTop = top;
    else if (top + height() > rows.scrollTop + rows.clientHeight) rows.scrollTop = top + height() - rows.clientHeight;
    measure();
  }
  function search(text: string): void {
    setQuery(text);
    setCursor(text.trim() && shown().length ? 0 : -1);
    rows.scrollTop = 0;
  }

  function showHidden(on: boolean): void {
    setHidden(on);
    setCursor(-1);
    writeStorage(localStorage, HIDDEN, on);
  }

  function choose(item: FileItem | undefined, byKey = false): void {
    if (!item) return;
    if (isFolder(item)) void open(pathOf(item), undefined, byKey);
    else if (isFile(item)) void save(item);
    else toast(item.kind === "link" ? "This link does not lead to a file or a folder." : "This is not a file that can be downloaded.");
  }
  async function save(item: FileItem): Promise<void> {
    if (fetching().includes(item)) return;
    setFetching((all) => [...all, item]);
    await startDownload(tab, pathOf(item));
    setFetching((all) => all.filter((other) => other !== item));
  }
  async function copy(path: string): Promise<void> {
    try { await navigator.clipboard.writeText(path); toast("Path copied.", { kind: "ok" }); } catch { toast("Your browser did not allow copying.", { kind: "error" }); }
  }
  const actions = (item: FileItem): MenuItem[] => [
    isFolder(item) ? { label: "Open", icon: "folder", onSelect: () => choose(item) } : { label: "Download", icon: "download", disabled: !isFile(item), onSelect: () => choose(item) },
    { label: "Copy path", icon: "copy", onSelect: () => void copy(pathOf(item)) },
    { label: "Insert its path", icon: "terminal", disabled: tab.status !== "connected", onSelect: () => { const path = pathOf(item); close(); typePaths(tab, [path]); } },
  ];

  function onKeyDown(event: KeyboardEvent): void {
    const target = event.target as Element, { key } = event;
    if (event.isComposing || target.closest(".menu")) return;
    if (target !== filter) {
      // What is typed goes to the filter, wherever the focus is. The name of a new folder is another field.
      const types = key.length === 1 && key !== " " && !event.ctrlKey && !event.metaKey && !event.altKey;
      if (target.matches(".rename") || !(types || ["ArrowDown", "ArrowUp", "Backspace"].includes(key))) return;
      filter.focus();
      if (types) return;
    }
    const page = Math.max(1, Math.floor(rows.clientHeight / height()) - 1);
    if (key === "ArrowDown") move(cursor() + 1);
    else if (key === "ArrowUp") move(cursor() - 1);
    else if (key === "PageDown") move(cursor() + page);
    else if (key === "PageUp") move(cursor() - page);
    else if (key === "Enter") { if (cursor() >= 0) choose(shown()[cursor()], true); else if (waiting().length) begin(); }
    else if (key === "Backspace" && !query()) up(true);
    else if (key === "Escape" && query()) { event.stopPropagation(); search(""); }
    else return;
    event.preventDefault();
  }

  // Uploads

  function add(files: File[]): void {
    if (!files.length) return;
    // With files that wait already these wait too. Otherwise the folder on screen is the one that was meant.
    const more = waiting().length > 0;
    setWaiting([...waiting(), ...files]);
    if (more) setTaken(undefined);
    else begin();
  }
  /** Upload what waits to the folder on screen. */
  function begin(answer?: "skip" | "number" | "replace"): void {
    const at = place();
    if (!at) return;
    const there = new Map(at.entries.map((item) => [item.name, item]));
    // A folder can't make room for a file, so next to that the file gets a number without a question.
    const isTaken = (file: File) => { const item = there.get(hostName(file.name)); return item !== undefined && isFile(item); };
    const double = waiting().filter(isTaken);
    if (double.length && !answer) return void setTaken({ names: double.map((file) => visible(file.name)), link: double.some((file) => there.get(hostName(file.name))!.kind === "link") });
    startUpload(tab, at.path, waiting().filter((file) => answer !== "skip" || !isTaken(file)).map((file) => ({ file, replace: answer === "replace" && isTaken(file) })));
    const fromTerminal = props.files?.includes(waiting()[0]!);
    batch(() => { setWaiting([]); setTaken(undefined); });
    // Who dropped them there goes on there, and sees how they get on.
    if (fromTerminal) close();
  }
  const names = (all: string[]) => (all.length > 2 ? `${all[0]} and ${all.length - 1} others` : all.join(" and "));

  async function create(name: string, byKey: boolean): Promise<void> {
    setNaming(false);
    if (byKey) filter.focus();
    const at = place()!.path;
    if (!name) return;
    try {
      await makeFolder(id, join(at, name.normalize("NFC")));
      await open(at, name.normalize("NFC"));
    } catch (error) {
      toast(`The folder was not made. ${errorText(error)}`, { kind: "error" });
    }
  }

  const when = (item: FileItem) => item.modified && (clock() - Date.parse(item.modified) > MONTH ? day(item.modified) : ago(item.modified, clock()));
  const about = (item: FileItem) => [visible(item.name), item.kind === "link" ? "link" : isFolder(item) ? "folder" : item.kind === "file" ? "file" : "no file", item.size !== undefined && fileSize(item.size), when(item)].filter(Boolean).join(", ");

  return (
    <Dialog title={`Files on ${tabName(tab)}`} width={760} onClose={close} footer={<>
      <label class="start files-hidden">
        <Switch label="Show hidden files" checked={hidden()} onChange={showHidden} />
        <span>Hidden files<Show when={concealed()}> ({concealed()})</Show></span>
      </label>
      <Button icon="folder-plus" aria-label="New folder" disabled={!place()} onClick={() => { rows.scrollTop = 0; setNaming(true); }}><span class="wide">New folder</span></Button>
      <Show when={!waiting().length}><Button variant="primary" icon="upload" disabled={!place()} onClick={() => picker.click()}>Upload</Button></Show>
      <input ref={picker} type="file" multiple hidden onChange={() => { add([...picker.files!]); picker.value = ""; }} />
    </>}>
      <div class="files" onKeyDown={onKeyDown} style={{ "--row": `${height()}px` }} aria-busy={busy()}>
        <div class="files-top">
          <div class="files-where">
            <IconButton icon="home" label="Home folder" onClick={() => void open("~")} />
            <nav class="files-path" aria-label="Folder" ref={trail}>
              <For each={crumbs(place()?.path ?? "/")}>
                {(part) => <button type="button" aria-current={part.path === place()?.path ? "location" : undefined} title={part.path === place()?.path ? "Look again" : undefined} onClick={() => void open(part.path)}>{visible(part.name)}</button>}
              </For>
            </nav>
            <Show when={busy() && place()}><Spinner /></Show>
          </div>
          <div class="search">
            <Icon name="search" />
            <input ref={filter} type="text" role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls={list} aria-activedescendant={cursor() >= 0 ? `${list}-${cursor()}` : undefined}
              autofocus={!touch && !waiting().length} autocomplete="off" autocapitalize="off" spellcheck={false} enterkeyhint="go" placeholder="Filter" aria-label="Filter this folder"
              value={query()} onInput={(event) => search(event.currentTarget.value)}
              onContextMenu={(event) => { if (event.button === 2 || cursor() < 0) return; event.preventDefault(); document.getElementById(`${list}-${cursor()}`)?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); }} />
            <Show when={query()}><button type="button" class="icon-btn small" aria-label="Clear" onClick={() => { search(""); filter.focus(); }}><Icon name="x" /></button></Show>
          </div>
        </div>
        <Show when={place() && problem()}>
          {(why) => <p class="callout files-note" data-tone="warn" role="alert"><Icon name="alert" /><span>{visible(why().path)} did not open. {why().text}</span></p>}
        </Show>
        <Show when={place()?.truncated}><p class="callout files-note"><Icon name="info" /><span>This folder has more files than Portal shows. These are the first {place()!.entries.length.toLocaleString()}.</span></p></Show>
        <p class="visually-hidden" role="status">{place() && plural(shown().length, "item")}</p>
        {/* A press in the list leaves the focus in the filter, so that the arrow keys go on working. */}
        <div class="files-list" ref={rows} onScroll={measure} onMouseDown={(event) => { if (!(event.target as Element).closest("button, input")) event.preventDefault(); }}>
          <Show when={naming()}>
            <div class="files-row"><Icon name="folder" /><RenameInput label="Name of the new folder" value="" maxLength={255} onSave={(name, byKey) => void create(name, byKey)} onCancel={() => { setNaming(false); filter.focus(); }} /></div>
          </Show>
          <Choose>
            <Match when={!place() && problem()}>
              {(why) => (
                <Show when={why().code !== "sign-in"} fallback={<EmptyState icon="lock" title="Sign in to the host first">Answer the question in the terminal. The files show up here after that.</EmptyState>}>
                  <EmptyState icon="alert" title={why().code === "no-sftp" ? "This host has no way to share files" : "Can't show the files"} actions={<>
                    <Button icon="refresh" busy={busy()} onClick={() => why().again()}>Try again</Button>
                    <Show when={props.path && why().code !== "no-sftp"}><Button icon="home" onClick={() => void open("~")}>Home folder</Button></Show>
                  </>}>{why().text}</EmptyState>
                </Show>
              )}
            </Match>
            <Match when={!place()}><div class="loading" role="status" aria-label="Loading the files"><For each={[62, 38, 51, 44, 70, 35, 57]}>{(width) => <div class="files-row"><i class="skeleton" style={{ width: `${width}%` }} /></div>}</For></div></Match>
            <Match when={shown().length}>
              <div id={list} role="listbox" aria-label={visible(place()!.path)} style={{ height: `${shown().length * height()}px`, "padding-top": `${first() * height()}px` }}>
                <For each={part()}>
                  {(item, index) => {
                    const at = () => first() + index();
                    return (
                      <div class="files-row" role="option" id={`${list}-${at()}`} aria-selected={cursor() === at()} aria-setsize={shown().length} aria-posinset={at() + 1} aria-label={about(item)} title={visible(item.name)}
                        data-kind={isFolder(item) ? "folder" : isFile(item) ? "file" : "other"} onClick={() => choose(item)} onContextMenu={(event) => { setCursor(at()); menu.open(event, actions(item)); }}>
                        <Show when={fetching().includes(item)} fallback={<Icon name={isFolder(item) ? "folder" : "file"} />}><Spinner /></Show>
                        <span class="files-name"><span class="truncate">{visible(item.name)}</span><Show when={item.kind === "link"}><Icon name="link" size={12} /></Show></span>
                        <span class="files-facts">
                          <span class="files-size">{item.size === undefined ? "" : fileSize(item.size)}</span>
                          <span class="files-time">{when(item)}</span>
                        </span>
                        <button type="button" class="icon-btn small" tabindex={-1} aria-label={`More for ${visible(item.name)}`} onClick={(event) => menu.open(event, actions(item))}><Icon name="more" /></button>
                      </div>
                    );
                  }}
                </For>
              </div>
            </Match>
            <Match when={query().trim()}><EmptyState icon="search" title="No file matches" actions={<Button onClick={() => { search(""); filter.focus(); }}>Clear filter</Button>}>Nothing in this folder has “{query().trim()}” in its name.</EmptyState></Match>
            <Match when={concealed()}><EmptyState icon="folder" title="Only hidden files here" actions={<Button onClick={() => showHidden(true)}>Show hidden files</Button>}>{plural(concealed(), "name starts", "names start")} with a dot.</EmptyState></Match>
            <Match when={!naming()}><EmptyState icon="folder" title="This folder is empty">{touch ? "Upload a file to it, or make a folder in it." : "Drop files here to upload them."}</EmptyState></Match>
          </Choose>
        </div>
        <Transfers tab={tab} />
        <Show when={waiting().length}>
          <section class="files-tray" aria-label="Files to upload">
            <Show when={taken()} fallback={<>
              <p><strong>{names(waiting().map((file) => visible(file.name)))}</strong><span>{fileSize(waiting().reduce((sum, file) => sum + file.size, 0))}. Choose the folder, then upload.</span></p>
              <Button variant="ghost" onClick={() => (props.files ? close() : setWaiting([]))}>Cancel</Button>
              <Button variant="primary" icon="upload" autofocus={!touch} busy={arriving()} disabled={failed()} onClick={() => begin()}>Upload here</Button>
            </>}>
              {(double) => <>
                <p role="alert"><strong>{names(double().names)}</strong><span>{double().names.length > 1 ? "are" : "is"} in this folder already{double().link ? ", and a link can't be replaced" : ""}.</span></p>
                <Button variant="ghost" onClick={() => begin("skip")}>Skip</Button>
                <Button ref={(node) => queueMicrotask(() => node.focus())} onClick={() => begin("number")}>Keep both</Button>
                <Show when={!double().link}><Button variant="danger" onClick={() => begin("replace")}>Replace</Button></Show>
              </>}
            </Show>
          </section>
        </Show>
        <Show when={dropping()}><div class="files-drop">Drop to upload to {visible(place()?.path.split("/").at(-1) || "this folder")}</div></Show>
        {menu.view()}
      </div>
    </Dialog>
  );
}
