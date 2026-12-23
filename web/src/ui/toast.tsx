import { createSignal, For, onCleanup, onMount, type JSX } from "solid-js";
import { createStore, produce } from "solid-js/store";
import { focusPage } from "../lib/focus";
import { Icon } from "./Icon";

export interface ToastOptions {
  kind?: "info" | "ok" | "error";
  /** One follow-up action, such as Undo. `leads`: to somewhere else, so whatever is open in front of that closes first. */
  action?: { label: string; run: () => void; leads?: boolean };
  /** Milliseconds; errors and messages with an action stay longer. */
  duration?: number;
}
interface Item extends ToastOptions { id: number; text: string }

const [items, setItems] = createStore<Item[]>([]);
/** For screen readers. Empty again soon: when it moves into a dialog, nothing in it is news. */
const [said, setSaid] = createSignal("");
/** Where messages can stand: this far from the bottom, above what is there, or below the tabs. */
export interface Room { floor: number; top?: boolean }
let room = (): Room => ({ floor: 0 });
const [place, setPlace] = createSignal(room());
/** Terminals know what stands in the corner where messages come. */
export const setRoom = (next: () => Room): void => { room = next; };
/**
 * Look again. Messages only go up while they are there: somebody may be about to press a button in one.
 * `anew`: a dialog opened or closed, so everything on the screen changes and nobody is.
 */
export const settle = (anew = !items.length): void => { setPlace((before) => { const now = room(); return anew || now.top ? now : before.top ? before : { floor: Math.max(before.floor, now.floor) }; }); };
const timers = new Map<number, ReturnType<typeof setTimeout>>();
/** Since when a message is in sight. A finger can be on its way to what was there before. */
const since = new Map<number, number>();
const early = (event: MouseEvent, id: number) => event.detail > 0 && performance.now() - since.get(id)! < 400;
let nextId = 1;
let host: HTMLElement | undefined;
/** Where the focus was before it came to a message. */
let back: HTMLElement | null = null;
let hush: ReturnType<typeof setTimeout>;

const say = (text: string) => { setSaid(text); clearTimeout(hush); hush = setTimeout(() => setSaid(""), 2000); };
const inSight = (id: number) => host?.querySelector(`[data-id="${id}"]`)?.checkVisibility() === true;
/** Its time only runs out in sight: on a phone a newer message can hide it, and so can the lock. */
const wait = (item: Item, time = item.duration ?? (item.action ? 12_000 : item.kind === "error" ? 8000 : 4000)): void => {
  clearTimeout(timers.get(item.id));
  timers.set(item.id, setTimeout(() => (inSight(item.id) ? dismiss(item.id) : wait(item)), time));
};
/** Nothing disappears under the pointer or the focus. */
const hold = () => timers.forEach(clearTimeout);
const release = () => { if (!host?.matches(":hover, :focus-within")) for (const item of items) wait(item, 5000); };

export function dismiss(id: number): void {
  const focused = host?.contains(document.activeElement), hidden = items.filter((item) => !inSight(item.id));
  clearTimeout(timers.get(id));
  timers.delete(id);
  since.delete(id);
  if (items.some((item) => item.id === id && item.text === said())) setSaid("");
  setItems(produce((list) => { const at = list.findIndex((item) => item.id === id); if (at >= 0) list.splice(at, 1); }));
  // The one behind it comes back.
  for (const item of hidden) if (item.id !== id && inSight(item.id)) { since.set(item.id, performance.now()); if (!host!.matches(":hover, :focus-within")) wait(item); }
  if (focused && document.activeElement === document.body) back?.isConnected ? back.focus({ preventScroll: true }) : focusPage();
}

/** For a message that is no longer true. */
export const takeBack = (text: string): void => { for (const item of items.filter((item) => item.text === text)) dismiss(item.id); };
/** Who signs out behind the lock leaves nothing for who picks up the device. */
export const forgetMessages = (): void => { hold(); setItems([]); setSaid(""); };

/** Behind the lock it waits, because it can name what is there. */
export function toast(text: string, options: ToastOptions = {}): void {
  const same = items.find((item) => item.text === text);
  if (same) dismiss(same.id);
  if (!items.length) settle();
  const item = { id: nextId++, text, ...options };
  setItems(items.length, item);
  if (items.length > 3) dismiss(items[0]!.id);
  // Showing the popover again lifts it above a dialog that opened in the meantime.
  if (host?.matches(":popover-open:not(:focus-within)")) host.hidePopover();
  if (!host?.matches(":popover-open")) host?.showPopover();
  if (host) say(text);
  since.set(item.id, performance.now());
  wait(item);
  if (host?.matches(":hover, :focus-within")) hold();
}

/** The dialog that everything else is dead behind. */
export const frontDialog = (): HTMLDialogElement | undefined => [...document.querySelectorAll<HTMLDialogElement>("dialog:modal")].at(-1);

async function act(event: MouseEvent, { id, action }: Item): Promise<void> {
  if (early(event, id)) return;
  if (!action!.leads) { action!.run(); return dismiss(id); }
  dismiss(id);
  // Each closes in its own way: a form offers its text back.
  for (let turn = 0, front; turn < 5 && (front = frontDialog()); turn++) {
    const dialog = front;
    await new Promise((closed) => { dialog.addEventListener("close", closed, { once: true }); dialog.close(); });
  }
  action!.run();
}

export const Toasts = (): JSX.Element => {
  let own!: HTMLDivElement;
  // Messages outlive the page that they came from: an edit can fail while the sign-in page opens, and an upload can end behind the lock.
  onMount(() => {
    host = own;
    if (!items.length) return;
    own.showPopover();
    for (const item of items) wait(item);
    // Not together with its region, or nobody hears it.
    setTimeout(() => { if (items.length) say(items.at(-1)!.text); }, 300);
  });
  onCleanup(() => { if (host === own) host = undefined; });
  return (
    // A dialog that opens takes this along, see Dialog.tsx.
    <div class="messages">
      {/* Always in the page: screen readers miss text in a region that appears together with it. */}
      <div class="visually-hidden" role="status">{said()}</div>
      <div class="toasts" data-top={place().top ? "" : undefined} style={{ "--floor": `${place().floor}px` }} popover="manual" ref={own} role="region" aria-label="Messages" onPointerEnter={hold} onPointerLeave={release}
        onFocusIn={(event) => { const from = event.relatedTarget as HTMLElement | null; if (from && !own.contains(from)) back = from; hold(); }} onFocusOut={() => setTimeout(release)}>
        <For each={items}>
          {(item) => (
            <div class="toast" data-id={item.id} data-kind={item.kind ?? "info"}>
              <Icon name={item.kind === "error" ? "alert" : item.kind === "ok" ? "check" : "info"} />
              <span>{item.text}</span>
              {item.action && <button type="button" class="link" onClick={(event) => void act(event, item)}>{item.action.label}</button>}
              <button type="button" class="icon-btn small" aria-label="Dismiss" onClick={(event) => { if (!early(event, item.id)) dismiss(item.id); }}><Icon name="x" /></button>
            </div>
          )}
        </For>
      </div>
    </div>
  );
};
