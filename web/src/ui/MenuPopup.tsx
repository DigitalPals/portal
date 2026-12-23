import { For, onCleanup, onMount, Show, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { Icon } from "./Icon";
import "./icons";
import type { Anchor, MenuItem } from "./Menu";

/** A popover menu at `anchor`, kept inside the window. Arrow keys, Home, End, Escape. */
export function MenuPopup(props: { anchor: Anchor; items: MenuItem[]; onClose: () => void }): JSX.Element {
  let menu!: HTMLDivElement;
  const opener = document.activeElement as HTMLElement | null;
  const buttons = () => [...menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
  const move = (step: number) => {
    const list = buttons();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    list[(at + step + list.length) % list.length]?.focus();
  };
  onMount(() => {
    menu.showPopover();
    const box = menu.getBoundingClientRect();
    const { x, y, right, top } = props.anchor;
    const left = right !== undefined ? right - box.width : x;
    menu.style.left = `${Math.max(8, Math.min(left, innerWidth - box.width - 8))}px`;
    // Below the button, else above it, else as low as it goes. The style sheet keeps it shorter than the window.
    const above = (top ?? y) - box.height;
    menu.style.top = `${y + box.height <= innerHeight - 8 ? y : above >= 8 ? above : innerHeight - box.height - 8}px`;
    buttons()[0]?.focus({ preventScroll: true });
  });
  onCleanup(() => { if (menu.contains(document.activeElement) || document.activeElement === document.body) opener?.focus({ preventScroll: true }); });
  return (
    // Outside of an open dialog nothing can be clicked.
    <Portal mount={[...document.querySelectorAll("dialog:modal")].at(-1) ?? document.body}>
      <div
        ref={menu} class="menu" popover="auto" role="menu"
        onToggle={(event) => { if (event.newState === "closed") props.onClose(); }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") move(1);
          else if (event.key === "ArrowUp") move(-1);
          else if (event.key === "Home") buttons()[0]?.focus();
          else if (event.key === "End") buttons().at(-1)?.focus();
          else if (event.key === "Tab") props.onClose();
          else return;
          event.preventDefault();
        }}
      >
        <For each={props.items}>
          {(item) => item === "separator" ? <hr /> : (
            <button type="button" role={item.checked === undefined ? "menuitem" : "menuitemradio"} aria-checked={item.checked} class="menu-item" classList={{ danger: item.danger }} disabled={item.disabled}
              onPointerMove={(event) => event.currentTarget.focus({ preventScroll: true })}
              onClick={() => { props.onClose(); item.onSelect(); }}>
              <Show when={item.checked ? "check" : item.icon} fallback={<span class="icon" />}>{(name) => <Icon name={name()} />}</Show>
              <span>{item.label}<Show when={item.note}><small>{item.note}</small></Show></span>
              <Show when={item.hint}><kbd>{item.hint}</kbd></Show>
            </button>
          )}
        </For>
      </div>
    </Portal>
  );
}
