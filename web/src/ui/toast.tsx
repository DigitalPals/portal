import { For, type JSX } from "solid-js";
import { createStore, produce } from "solid-js/store";
import { focusPage } from "../lib/focus";
import { Icon } from "./Icon";

export interface ToastOptions {
  kind?: "info" | "ok" | "error";
  /** One follow-up action, such as Undo. */
  action?: { label: string; run: () => void };
  /** Milliseconds; errors and messages with an action stay longer. */
  duration?: number;
}
interface Item extends ToastOptions { id: number; text: string }

const [items, setItems] = createStore<Item[]>([]);
const timers = new Map<number, ReturnType<typeof setTimeout>>();
let nextId = 1;
let host: HTMLElement | undefined;
/** Where the focus was before it came to a message. */
let back: HTMLElement | null = null;

export function dismiss(id: number): void {
  const focused = host?.contains(document.activeElement);
  clearTimeout(timers.get(id));
  setItems(produce((list) => { const at = list.findIndex((item) => item.id === id); if (at >= 0) list.splice(at, 1); }));
  if (focused && document.activeElement === document.body) back?.isConnected ? back.focus({ preventScroll: true }) : focusPage();
}

const wait = (id: number, time: number) => { clearTimeout(timers.get(id)); timers.set(id, setTimeout(() => dismiss(id), time)); };
/** Nothing disappears under the pointer or the focus. */
const hold = () => timers.forEach(clearTimeout);
const release = () => { if (!host!.matches(":hover, :focus-within")) for (const item of items) wait(item.id, 5000); };

/** For a message that is no longer true. */
export const takeBack = (text: string): void => { for (const item of items.filter((item) => item.text === text)) dismiss(item.id); };

export function toast(text: string, options: ToastOptions = {}): void {
  const same = items.find((item) => item.text === text);
  if (same) dismiss(same.id);
  const id = nextId++;
  setItems(items.length, { id, text, ...options });
  if (items.length > 3) dismiss(items[0]!.id);
  // Showing the popover again lifts it above a dialog that opened in the meantime.
  if (host?.matches(":popover-open:not(:focus-within)")) host.hidePopover();
  if (!host?.matches(":popover-open")) host?.showPopover();
  wait(id, options.duration ?? (options.action ? 12_000 : options.kind === "error" ? 8000 : 4000));
  if (host?.matches(":hover, :focus-within")) hold();
}

export const Toasts = (): JSX.Element => (
  <>
    {/* Always in the page: screen readers miss text in a region that appears together with it. */}
    <div class="visually-hidden" role="status">{items.at(-1)?.text}</div>
    <div class="toasts" popover="manual" ref={(node) => { host = node; }} role="region" aria-label="Messages" onPointerEnter={hold} onPointerLeave={release}
      onFocusIn={(event) => { const from = event.relatedTarget as HTMLElement | null; if (from && !host!.contains(from)) back = from; hold(); }} onFocusOut={() => setTimeout(release)}>
      <For each={items}>
        {(item) => (
          <div class="toast" data-kind={item.kind ?? "info"}>
            <Icon name={item.kind === "error" ? "alert" : item.kind === "ok" ? "check" : "info"} />
            <span>{item.text}</span>
            {item.action && <button type="button" class="link" onClick={() => { item.action!.run(); dismiss(item.id); }}>{item.action.label}</button>}
            <button type="button" class="icon-btn small" aria-label="Dismiss" onClick={() => dismiss(item.id)}><Icon name="x" /></button>
          </div>
        )}
      </For>
    </div>
  </>
);
