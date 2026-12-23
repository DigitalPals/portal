import type { Terminal } from "@xterm/xterm";
import { createEffect, createMemo, createSignal, on, onCleanup, Show, type JSX } from "solid-js";
import type { VaultPassword } from "../api/types";
import { hostOf, type Tab } from "../data/tabs";
import { currentTab } from "../lib/router";
import { address, errorText, isMac } from "../lib/util";
import { openOverlay, overlay } from "../shell/overlays";
import { Spinner } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { createMenu, type MenuItem } from "../ui/Menu";
import { toast } from "../ui/toast";
import { ClosedKey } from "../vault/client";
import { isClosed } from "../vault/closed";
import { fittingPassword, noteUse, passwordChoices, proofOf, readPassword, vaultPasswords } from "../vault/passwords";
import { keyUnderway } from "../vault/putKey";
import { elsewhere, goOn } from "../files/shell";
import { visible } from "../files/paths";
import { watchQuestions, type PasswordQuestion } from "./question";
import "../styles/fill.css";

// Offers a password of the vault when the terminal asks for one. Any program on a host can
// ask, also one that wants to steal it. So nothing is typed without a tap, each tap types it
// once, and the button says which password goes to which machine. Only what the owner wrote
// is in there, nothing of what the program says.

/** A shell only sees Enter, and no browser uses it in a page. With Alt (Option) it is about another password. */
const KEYS = isMac ? "⌘Enter" : "Ctrl+Shift+Enter", OTHER_KEYS = isMac ? "⌥⌘Enter" : "Ctrl+Alt+Shift+Enter";
const isOurs = (event: KeyboardEvent) => event.key === "Enter" && (isMac ? event.metaKey && !event.ctrlKey && !event.shiftKey : event.ctrlKey && event.shiftKey && !event.metaKey);
/** A program can put its question, and so the button, under a finger that is on its way down. */
const TOO_SOON = 400;

type Send = (data: string | Uint8Array<ArrayBuffer>) => void;

/** `moved`: what stands at the bottom of the terminal takes another place than before. */
export default function Fill(props: { tab: Tab; term: Terminal; send: Send; moved: () => void }): JSX.Element {
  const { tab, term } = props;
  const [question, setQuestion] = createSignal<PasswordQuestion>();
  const [bottom, setBottom] = createSignal(0);
  let watch: ReturnType<typeof watchQuestions> | undefined;
  let anchor!: HTMLDivElement, stack!: HTMLDivElement;

  const some = createMemo(() => vaultPasswords().length > 0);
  createEffect(() => {
    if (!some()) return;
    watch = watchQuestions(term, tab.target, setQuestion, { gone: () => elsewhere(tab.id), go: () => goOn(tab.id) });
    onCleanup(() => { watch!.stop(); watch = undefined; setQuestion(undefined); });
  });
  const asked = createMemo(() => (tab.status === "connected" ? question() : undefined));
  const fitting = createMemo(() => { const now = asked(); return now && fittingPassword(now, tab.target, hostOf(tab)); });
  /** A key that goes onto this host once the owner has signed in. */
  const key = createMemo(() => (tab.status === "connected" ? keyUnderway(tab.id) : undefined));

  // Below the question when there is room, else above it: the owner has to be able to read it.
  const settle = () => {
    const screen = anchor.parentElement?.querySelector<HTMLElement>(".xterm-screen");
    if (!screen) return;
    const { cursorY } = term.buffer.active, line = screen.clientHeight / term.rows, edge = anchor.getBoundingClientRect().top - screen.getBoundingClientRect().top;
    const room = edge - (cursorY + 1) * line, height = stack.offsetHeight, next = room >= height + 20 ? 12 : edge - cursorY * line + 8;
    setBottom(next);
    // Uploads and messages stand in this corner too. They come and go, but the names on the button have to be readable.
    anchor.parentElement!.style.setProperty("--offer", `${next + height}px`);
    // Once it is there.
    queueMicrotask(props.moved);
  };
  createEffect(() => {
    if (!asked() && !key()) return props.moved();
    fitting();
    settle();
  });
  const resized = term.onResize(() => queueMicrotask(settle));
  onCleanup(() => resized.dispose());

  return (
    <div class="fill" ref={anchor}>
      {/* Always there: screen readers miss what appears together with its region. */}
      <div class="fill-stack" ref={stack} role="status" style={{ bottom: `${bottom()}px` }}>
        <Show when={key()}>{(key) => <p class="fill-key"><Icon name="key" />The key {key()} goes onto {hostOf(tab)?.name ?? tab.target.hostname} as soon as you have signed in here.</p>}</Show>
        {/* Another question is another button, so nothing stays open from the one before. */}
        <Show when={asked()} keyed>
          {(now) => <Offer tab={tab} question={now} fitting={fitting()} waits={() => asked() === now && watch?.check(now) === true} send={(line) => { props.send(line); watch?.answered(); }} />}
        </Show>
      </div>
    </div>
  );
}

/** The button for one question. `waits` looks whether the program still asks it. */
function Offer(props: { tab: Tab; question: PasswordQuestion; fitting: VaultPassword | undefined; waits: () => boolean; send: Send }): JSX.Element {
  const { tab, question } = props, { target } = tab;
  const [busy, setBusy] = createSignal(false);
  const menu = createMenu();
  let box!: HTMLDivElement, main: HTMLButtonElement | undefined, more!: HTMLButtonElement;
  /** Since when it says what it says. */
  let since = 0;
  createEffect(on(() => `${props.fitting?.id} ${props.fitting?.name}`, () => { since = performance.now(); }));

  async function type({ id, name }: VaultPassword): Promise<void> {
    if (busy()) return;
    let password: Uint8Array<ArrayBuffer> | undefined;
    setBusy(true);
    try {
      password = await readPassword({ id, name });
      // The passkey can take a while. By now a shell can be listening, which shows what is typed.
      if (!props.waits()) throw new Error("The terminal no longer asks for a password, so nothing was typed.");
      const line = new Uint8Array(password.length + 1);
      line.set(password);
      line[password.length] = 13; // Enter
      props.send(line);
      line.fill(0);
      if (!question.elsewhere) noteUse(question, target, id);
    } catch (error) {
      toast(errorText(error), { kind: "error", ...(error instanceof ClosedKey && { action: { label: "Type it in again", run: () => openOverlay({ kind: "vault-password", id }), leads: true } }) });
    } finally {
      password?.fill(0);
      setBusy(false);
    }
  }

  const items = (): MenuItem[] => [
    ...passwordChoices(question, target).map((entry): MenuItem => {
      const locked = isClosed(proofOf(entry));
      return { label: entry.name, icon: locked ? "lock" : "password", hint: locked ? "Can't be opened" : undefined, disabled: locked, onSelect: () => void type(entry) };
    }),
    "separator",
    { label: "Add a password…", icon: "plus", onSelect: () => openOverlay({ kind: "vault-password" }) },
  ];
  /** `detail` is 0 for the keyboard and for screen readers. */
  const early = (event: MouseEvent) => event.detail > 0 && performance.now() - since < TOO_SOON;
  const choose = (event: MouseEvent) => { if (!early(event) && !busy()) menu.open(event, items()); };

  const onKey = (event: KeyboardEvent) => {
    if (!isOurs(event)) return;
    const stop = () => { event.preventDefault(); event.stopPropagation(); };
    // Held down it is one tap. By then the list can have the focus, and there Enter would choose.
    if (event.repeat) return stop();
    if (overlay() || document.querySelector("dialog[open]")) return;
    // Only in the terminal itself: in a text field next to it the same keys mean something else.
    const { activeElement } = document;
    if (activeElement === document.body ? currentTab() !== tab.id : !box.closest(".term")!.querySelector(".term-screen")!.contains(activeElement)) return;
    stop();
    (event.altKey ? more : main ?? more).click();
  };
  addEventListener("keydown", onKey, { capture: true });
  onCleanup(() => removeEventListener("keydown", onKey, { capture: true }));

  const shortcut = isMac ? "Meta+Enter" : "Control+Shift+Enter";
  const name = () => hostOf(tab)?.name ?? target.hostname;
  const Mark = () => <Show when={busy()} fallback={<Icon name="password" size={18} />}><Spinner /></Show>;
  /** Somebody with a stolen sign-in can change the list of hosts, so this has to be readable. */
  const Where = () => <small class="mono">{visible(address(target))}</small>;
  return (
    // Without this the button takes the focus, and on a phone the keyboard closes.
    <div class="fill-offer" ref={box} on:mousedown={(event: MouseEvent) => event.preventDefault()}>
      <Show when={props.fitting} fallback={
        <button type="button" class="fill-type" ref={(node) => { more = node; main = undefined; }} aria-busy={busy() || undefined} aria-keyshortcuts={shortcut} aria-haspopup="menu" aria-expanded={menu.isOpen()} onClick={choose}>
          <Mark />
          <Show when={question.elsewhere} fallback={<span class="fill-what"><span>Choose a password to type on <strong>{name()}</strong></span><Where /></span>}>
            <span class="fill-what"><span>Choose a password to type</span><small>Another machine than <strong>{name()}</strong> may be asking</small></span>
          </Show>
          <kbd>{KEYS}</kbd>
        </button>
      }>
        {(entry) => (
          <>
            <button type="button" class="fill-type" ref={main} aria-busy={busy() || undefined} aria-keyshortcuts={shortcut} title="Types it and presses Enter" onClick={(event) => { if (!early(event)) void type(entry()); }}>
              <Mark />
              <span class="fill-what"><span>Type <strong>{entry().name}</strong> on <strong>{name()}</strong></span><Where /></span>
              <kbd>{KEYS}</kbd>
            </button>
            <button type="button" class="fill-more" ref={more} aria-label="Another password" aria-keyshortcuts={isMac ? "Alt+Meta+Enter" : "Control+Alt+Shift+Enter"} title={`Another password (${OTHER_KEYS})`} aria-haspopup="menu" aria-expanded={menu.isOpen()} onClick={choose}><Icon name="chevron-down" /></button>
          </>
        )}
      </Show>
      {menu.view()}
    </div>
  );
}
