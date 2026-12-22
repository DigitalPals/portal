import { createEffect, createSignal, lazy, on, onCleanup, onMount, Show, Suspense, type JSX } from "solid-js";
import { fontSize, prefs, scrollSpeed, theme } from "../data/prefs";
import { sessionOutput } from "../data/sessions";
import { hostOs, noteHost } from "../data/hosts";
import { tabName } from "../data/names";
import { closeTab, hostOf, moveTab, openTab, tabs, updateTab, type Tab } from "../data/tabs";
import { api, ApiError, socketProtocols } from "../api/http";
import type { HubSession } from "../api/types";
import { currentTab } from "../lib/router";
import { errorText, isMac, now } from "../lib/util";
import { overlay } from "../shell/overlays";
import { Button } from "../ui/controls";
import { Dialog } from "../ui/Dialog";
import { createMenu } from "../ui/Menu";
import { detectOs } from "../ui/os";
import { toast } from "../ui/toast";
import { ClosedKey } from "../vault/client";
import { vaultKey } from "../vault/entries";
import { privateKey, unlockVault } from "../vault/vault";
import { cleanPaste, copyText, fromEvent, MAX_IMAGE, pasteName, readClipboard, toBase64, toPng, type Pasted } from "./clipboard";
import { Connection, type ConnectionState } from "./connection";
import { KeyBar } from "./KeyBar";
import { withModifiers, type Modifier } from "./keys";
import { installLinks, openAddress } from "./links";
import { registerTerminal, type TerminalHandle } from "./registry";
import { runWhenReady, signInRefused } from "./runner";
import { fontReady, TerminalScreen } from "./screen";
import { StatePanel } from "./StatePanel";
import { installTouch } from "./touch";

const SearchBar = lazy(() => import("./SearchBar"));
const touchscreen = matchMedia("(pointer: coarse)").matches;
const hint = (key: string) => (touchscreen ? undefined : (isMac ? "⌘" : "Ctrl+Shift+") + key);

/** Connections of all open tabs, for events that concern every one of them. */
export const connections = new Map<string, Connection>();

/** One tab: a terminal, its connection and what is shown around them. */
export function TerminalPane(props: { tab: Tab }): JSX.Element {
  // The store item stays the same for as long as the tab is open.
  const tab = props.tab, { id } = tab;
  const visible = () => currentTab() === id;
  const [screen, setScreen] = createSignal<TerminalScreen>();
  const [state, setState] = createSignal<ConnectionState>({ status: "connecting" });
  const [slow, setSlow] = createSignal(false);
  const [content, setContent] = createSignal(false);
  /** Whether the server turned the sign-in down; known once the last output is read. */
  const [refused, setRefused] = createSignal<boolean>();
  const [closedKey, setClosedKey] = createSignal(false);
  const [finding, setFinding] = createSignal(false);
  const [link, setLink] = createSignal<string>();
  const [question, setQuestion] = createSignal<{ text: string; run: boolean }>();
  const [upload, setUpload] = createSignal<number>();
  const [dropping, setDropping] = createSignal(false);
  const [modifiers, setModifiers] = createSignal<{ ctrl: Modifier; alt: Modifier }>({ ctrl: "off", alt: "off" });
  const menu = createMenu();
  let pane!: HTMLElement, host!: HTMLDivElement;
  let connection: Connection | undefined;
  let shown = false, flagged = Boolean(tab.unseen), focusFind = () => {};
  /** Until then new output is a program drawing its screen again, which is no news. */
  let quiet = 0;
  const hush = () => { quiet = performance.now() + 1500; };

  const focus = () => screen()?.term.focus();
  /** After a click elsewhere, but not on a phone: there it would open the keyboard. */
  const focusBack = () => { if (!touchscreen) focus(); };

  // Input

  function typed(data: string | Uint8Array<ArrayBuffer>): void {
    const { ctrl, alt } = modifiers();
    if (typeof data === "string" && (ctrl !== "off" || alt !== "off")) {
      data = withModifiers(data, { ctrl: ctrl !== "off", alt: alt !== "off" });
      setModifiers({ ctrl: ctrl === "once" ? "off" : ctrl, alt: alt === "once" ? "off" : alt });
    }
    connection?.send(data);
  }

  function send(data: string): void {
    connection?.send(data);
    screen()?.term.scrollToBottom();
  }

  function paste(text: string, { run = false } = {}): void {
    let clean = cleanPaste(text);
    if (run) clean = clean.replace(/[\r\n]+$/, "");
    const at = screen();
    if (!clean || !at) return;
    // Without bracketed paste a shell runs every line at once.
    if (/[\r\n]/.test(clean) && !at.term.modes.bracketedPasteMode && !at.fullScreen()) setQuestion({ text: clean, run });
    else insert(clean, run);
  }

  function insert(text: string, run: boolean): void {
    screen()?.term.paste(text);
    if (run) send("\r"); // behind the end of a bracketed paste
  }
  const closeQuestion = () => { setQuestion(undefined); focusBack(); };

  function take(pasted: Pasted): void {
    if (!pasted) return;
    if ("text" in pasted) paste(pasted.text);
    else void (async () => { for (const image of pasted.images) await uploadImage(image); })();
  }

  async function pasteClipboard(): Promise<void> {
    try { take(await readClipboard()); } catch (error) { toast(errorText(error), { kind: "error" }); }
    focusBack();
  }

  async function uploadImage(image: Blob): Promise<void> {
    if (upload() !== undefined) { toast("Wait until the other image is on the server."); return; }
    setUpload(0);
    try {
      const png = await toPng(image);
      if (png.size > MAX_IMAGE) throw new Error("This image is larger than 48 MB.");
      const path = await connection!.upload(pasteName(), await toBase64(png), setUpload);
      paste(path);
    } catch (error) {
      toast(`The image was not uploaded. ${errorText(error)}`, { kind: "error" });
    } finally {
      setUpload(undefined);
    }
  }

  async function copySelection(): Promise<boolean> {
    const text = screen()?.term.getSelection();
    if (!text) return false;
    const copied = await copyText(text);
    if (!copied) toast("Your browser did not allow copying.", { kind: "error" });
    return copied;
  }

  /** false: xterm.js leaves the key alone. */
  function onKey(event: KeyboardEvent): boolean {
    if (event.type !== "keydown") return true;
    const key = event.key.toLowerCase(), { ctrlKey: ctrl, shiftKey: shift } = event, plain = !event.altKey && !event.metaKey;
    const does = (action: () => void) => { event.preventDefault(); action(); return false; };
    // Not for an Enter that is still held down from the command that ended the session.
    if (key === "enter" && state().status === "ended") return does(() => { if (!event.repeat) startAgain(); });
    if (key === "f11") return false; // the browser's full screen
    if (!plain) return true;
    if (ctrl && (shift ? key === "c" : key === "insert")) return does(() => void copySelection());
    if (ctrl && shift && key === "a") return does(() => screen()?.term.selectAll());
    // The browser answers these with a paste event, which needs no permission.
    if (shift && (ctrl ? key === "v" : key === "insert")) { expectPaste(); return false; }
    return true;
  }

  // "Paste as plain text" can leave out an image. Then ask for the clipboard itself.
  let pasteTimer: ReturnType<typeof setTimeout> | undefined;
  const expectPaste = () => { pasteTimer = setTimeout(() => void pasteClipboard(), 120); };
  function onPaste(event: ClipboardEvent): void {
    event.preventDefault();
    event.stopPropagation();
    const pasted = fromEvent(event.clipboardData);
    if (!pasted) return;
    clearTimeout(pasteTimer);
    take(pasted);
  }

  function onMenu(event: MouseEvent): void {
    const term = screen()?.term;
    if (!term) return;
    event.stopPropagation(); // xterm.js would move its text field below the pointer
    // The program has seen the click already. Shift asks for this menu anyway.
    if (term.modes.mouseTrackingMode !== "none" && !event.shiftKey) return event.preventDefault();
    menu.open(event, [
      { label: "Copy", icon: "copy", hint: hint("C"), disabled: !term.hasSelection(), onSelect: () => void copySelection() },
      { label: "Paste", icon: "clipboard", hint: hint("V"), onSelect: () => void pasteClipboard() },
      "separator",
      { label: "Find", icon: "search", hint: hint("F"), onSelect: openSearch },
      { label: "Select all", onSelect: () => term.selectAll() },
      { label: "Clear", onSelect: () => term.clear() },
    ]);
  }

  const openSearch = () => { if (finding()) focusFind(); else setFinding(true); };
  const closeSearch = () => { setFinding(false); focus(); };

  // Connection

  /** A new session on the same host, in the same place. The old one keeps its history on the Hub. */
  function startAgain(): void {
    const at = tabs.findIndex((item) => item.id === id), next = crypto.randomUUID();
    openTab({ id: next, hostId: tab.hostId, name: tab.name, target: { ...tab.target }, keyId: tab.keyId, attach: false });
    moveTab(next, at);
    closeTab(id);
  }

  const reconnect = () => {
    const { status } = state();
    if (status === "ended") startAgain();
    else if (status === "failed") connection?.retry();
    else connection?.reconnect();
    focusBack();
  };

  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  function onState(next: ConnectionState): void {
    clearTimeout(slowTimer);
    const waiting = next.status === "connecting" || next.status === "reconnecting";
    if (!waiting) setSlow(false);
    else if (!slow()) slowTimer = setTimeout(() => setSlow(true), next.status === "connecting" ? 250 : 700);
    if (next.status === "ended") {
      const at = screen()!;
      at.finish(() => setRefused(signInRefused(at.term)));
    }
    const back = next.status === "connected" && (state().status === "verify" || state().status === "failed" || state().status === "connecting");
    if (next.status === "connected" && (tab.attach || state().status === "reconnecting")) hush();
    setState(next);
    updateTab(id, { status: next.status, error: next.status === "failed" ? next.error : undefined });
    if (back && visible() && !overlay()) focusBack();
  }

  let titleTimer: ReturnType<typeof setTimeout> | undefined;
  function onTitle(title: string): void {
    clearTimeout(titleTimer);
    titleTimer = setTimeout(() => updateTab(id, { title: title.replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim().slice(0, 200) || undefined }), 150);
  }

  let rang = 0;
  function onBell(): void {
    if (!shown || performance.now() - rang < 400) return;
    rang = performance.now();
    pane.animate({ boxShadow: [`inset 0 0 0 2px ${theme().accent}`, "inset 0 0 0 2px transparent"] }, { duration: 260, easing: "ease-out" });
  }

  let told = -Infinity;
  async function onCopy(text: string): Promise<void> {
    if (!shown) return;
    if (!await copyText(text)) return toast(`${tabName(tab)} wants to copy text.`, { action: { label: "Copy", run: () => void copyText(text) } });
    // The server did this, not the user. An editor may do it with every word.
    if (performance.now() - told < 5000) return;
    told = performance.now();
    toast(`${tabName(tab)} copied text to your clipboard.`);
  }

  onMount(async () => {
    let gone = false;
    const undo: (() => void)[] = [];
    onCleanup(() => {
      gone = true;
      for (const timer of [slowTimer, titleTimer, pasteTimer]) clearTimeout(timer);
      for (const step of undo) step();
    });
    await fontReady;
    if (gone) return;

    const created = new TerminalScreen(host, { theme: theme(), fontSize: fontSize(), label: `Terminal, ${tab.name}` }, {
      input: typed, title: onTitle, bell: onBell, copy: (text) => void onCopy(text),
      resized: () => { hush(); connection?.resized(); },
      output: () => {
        if (!content()) setContent(true);
        if (!shown && !flagged && performance.now() > quiet) { flagged = true; updateTab(id, { unseen: true }); }
      },
    });
    const { term } = created;
    term.attachCustomKeyEventHandler(onKey);
    installLinks(term, {
      hover: setLink,
      tap: (url) => { if (touchscreen) toast(url, { action: { label: "Open", run: () => openAddress(url) } }); },
    });
    undo.push(installTouch(host, term, (x, y) => {
      host.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y + 20, shiftKey: true })); // below the selected word
    }));
    // Before xterm.js sees them.
    host.addEventListener("paste", onPaste, { capture: true });
    host.addEventListener("contextmenu", onMenu, { capture: true });

    // The first terminal of a tab may start the session. One that comes later, after signing in again, asks first.
    const unsure = tab.begun;
    updateTab(id, { begun: true });
    const own = connection = new Connection({
      id, target: { ...tab.target }, attach: tab.attach, unsure, detectOs: Boolean(tab.hostId && !hostOs(hostOf(tab))),
      screen: {
        size: () => created.size(), fullScreen: () => created.fullScreen(),
        write: (data, done) => created.write(data, done),
        restore: (data, fresh) => { setContent(true); return created.restore(data, fresh); },
      },
      socket: () => new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/sessions/terminal`, socketProtocols()),
      session: async () => (await api<{ sessions: HubSession[] }>("GET", "/api/sessions")).sessions.find((session) => session.session_id === id),
      output: (bytes) => sessionOutput(id, bytes).catch((error) => {
        if (error instanceof ApiError && error.status === 404) return new Uint8Array();
        throw error;
      }),
      ...(tab.keyId && {
        unlock: () => unlockVault().catch((error) => { throw new Error(errorText(error)); }),
        privateKey: () => { setClosedKey(false); return privateKey(tab.keyId!).catch((error) => { setClosedKey(error instanceof ClosedKey); throw error; }); },
      }),
      onState,
      onStarted: () => { if (tab.hostId) noteHost(tab.hostId, { connected: now() }); },
      onOs: (uname, osRelease) => { if (tab.hostId) noteHost(tab.hostId, { os: detectOs(uname, osRelease) }); },
    });
    connections.set(id, own);
    undo.push(() => { connections.delete(id); own.close(); created.dispose(); });
    undo.push(registerTerminal(id, {
      focus, paste, send, openSearch, copySelection, pasteClipboard, uploadImage, reconnect,
      clear: () => { term.clear(); focusBack(); },
    } satisfies TerminalHandle));
    if (tab.run) {
      undo.push(runWhenReady(term, tab.run, send, () => updateTab(id, { run: undefined })));
    }

    const sizes = new ResizeObserver(([entry]) => created.fit(entry!.contentRect.width, entry!.contentRect.height));
    sizes.observe(host);
    undo.push(() => sizes.disconnect());
    setScreen(created);
    // The tab in front goes first after a reload; the others follow behind it.
    if (visible()) own.start();
    else { const timer = setTimeout(() => own.start(), 400 + 150 * tabs.findIndex((item) => item.id === id)); undo.push(() => clearTimeout(timer)); }
  });

  createEffect(() => {
    const at = screen();
    if (!at) return;
    const back = !shown;
    shown = visible();
    if (!shown) return at.hide();
    at.show();
    flagged = false;
    if (tab.unseen) updateTab(id, { unseen: false });
    if (back) connection?.front(); else connection?.wake();
    // A click on a tab moves the focus to that tab right after this.
    requestAnimationFrame(() => { if (shown && !overlay() && !pane.contains(document.activeElement)) focusBack(); });
  });
  createEffect(() => { screen()?.setTheme(theme()); });
  createEffect(() => { screen()?.setFontSize(fontSize()); });
  createEffect(() => { const at = screen(); if (at) at.term.options.scrollSensitivity = scrollSpeed(); });
  createEffect(() => { const at = screen(); if (at) at.term.options.cursorBlink = prefs.cursorBlink; });
  createEffect(() => { screen()?.setScreenReader(prefs.screenReader); });
  createEffect(on(finding, (open) => { if (!open) focusFind = () => {}; }));

  return (
    <section class="term" ref={pane} hidden={!visible()} role="tabpanel" id={`panel-${id}`} aria-labelledby={`tab-${id}`}
      data-dropping={dropping() ? "" : undefined} data-paused={slow() && content() ? "" : undefined}
      on:dragover={(event: DragEvent) => { if (event.dataTransfer?.types.includes("Files")) { event.preventDefault(); setDropping(true); } }}
      on:dragleave={(event: DragEvent) => { if (!pane.contains(event.relatedTarget as Node | null)) setDropping(false); }}
      on:drop={(event: DragEvent) => {
        event.preventDefault();
        setDropping(false);
        const dropped = fromEvent(event.dataTransfer);
        if (dropped) take(dropped); else toast("Only images can be dropped here.");
        focusBack();
      }}
      on:pointerup={() => { if (prefs.copyOnSelect && screen()?.term.hasSelection()) void copySelection(); }}>
      <div class="term-screen" ref={host} />
      <Show when={finding() && screen()}>
        {(at) => <Suspense><SearchBar term={at().term} onClose={closeSearch} ref={(run) => { focusFind = run; }} /></Suspense>}
      </Show>
      <Show when={link()}>{(url) => <div class="term-link"><span>{url()}</span><kbd>{isMac ? "⌘" : "Ctrl"}+click</kbd></div>}</Show>
      <Show when={upload() !== undefined}>
        <div class="term-upload" role="status">
          <span>{upload()! < 1 ? "Uploading image" : "Saving image on the server"}</span>
          <progress value={upload()} max={1} />
        </div>
      </Show>
      <StatePanel tab={tab} state={state()} slow={slow()} content={content()} refused={refused()} closedKey={closedKey() ? vaultKey(tab.keyId) : undefined} actions={{
        retry: (withoutKey) => { connection?.retry(withoutKey); focusBack(); },
        reconnect: () => { connection?.reconnect(); focusBack(); },
        answer: (accepted) => connection?.answerHostKey(accepted),
        startAgain,
      }} />
      <Show when={touchscreen && state().status !== "ended" && screen()}>
        {(at) => <KeyBar term={at().term} ctrl={modifiers().ctrl} alt={modifiers().alt} send={typed} paste={() => void pasteClipboard()}
          onModifier={(key, value) => setModifiers({ ...modifiers(), [key]: value })} />}
      </Show>
      <Show when={question()} keyed>
        {({ text, run }) => {
          const count = lines(text), verb = run ? "Run" : "Paste";
          return (
            <Dialog title={count > 1 ? `${verb} ${count} lines?` : "Paste and run?"} onClose={closeQuestion}
              description="This shell runs each line as soon as it arrives."
              onSubmit={() => { insert(text, run); closeQuestion(); }}
              footer={<><Button onClick={closeQuestion}>Cancel</Button><Button variant="primary" type="submit" autofocus>{verb}</Button></>}>
              <pre class="term-paste">{text.slice(0, 4000)}</pre>
            </Dialog>
          );
        }}
      </Show>
      {menu.view()}
    </section>
  );
}

const lines = (text: string): number => text.replace(/[\r\n]+$/, "").split(/\r\n|\r|\n/).length;
