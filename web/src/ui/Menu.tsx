import { createSignal, onMount, Show, type JSX } from "solid-js";
import type { IconName } from "./Icon";
import { didNotOpen, whenIdle } from "./late";

export type MenuItem =
  | { label: string; /** A second, quiet line. */ note?: string; icon?: IconName; hint?: string; /** Other words for it, for who searches. */ also?: string; danger?: boolean; disabled?: boolean; /** For a choice: shows a check mark when true. */ checked?: boolean; onSelect: () => void }
  | "separator";

export interface Anchor { x: number; y: number; right?: number; top?: number }

const load = () => import("./MenuPopup").then((file) => file.MenuPopup);

/**
 * Menu state for one trigger. `open(event, items)` works from a button click (below
 * the button) and from a context menu event (at the pointer). `items` can also load
 * them, to keep them out of the first page. Render `view()` once.
 */
export function createMenu(): { open: (event: MouseEvent, items: MenuItem[] | (() => Promise<MenuItem[]>)) => void; isOpen: () => boolean; view: () => JSX.Element } {
  const [state, setState] = createSignal<{ anchor: Anchor; items: MenuItem[]; Popup: Awaited<ReturnType<typeof load>> }>();
  onMount(() => whenIdle(() => void load().catch(() => {})));
  return {
    isOpen: () => state() !== undefined,
    open(event, items) {
      event.preventDefault();
      event.stopPropagation();
      const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
      const atPointer = event.type === "contextmenu" && event.clientX > 0;
      const anchor = atPointer ? { x: event.clientX, y: event.clientY } : { x: box.left, y: box.bottom + 4, right: box.right, top: box.top - 4 };
      Promise.all([load(), Array.isArray(items) ? items : items()]).then(([Popup, items]) => setState({ anchor, items, Popup }), didNotOpen);
    },
    view: () => <Show when={state()} keyed>{(open) => <open.Popup anchor={open.anchor} items={open.items} onClose={() => setState(undefined)} />}</Show>,
  };
}
