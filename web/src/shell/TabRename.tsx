import { onCleanup, onMount, type JSX } from "solid-js";
import { tabName } from "../data/names";
import { renameSession } from "../data/sessions";
import { updateTab, type Tab } from "../data/tabs";
import { terminal } from "../terminal/registry";
import { report } from "./actions";
import { setRenaming } from "./TabBar";

export const renameTab = (tab: Tab): void => { setRenaming({ id: tab.id, Field: RenameField }); };

/** Enter or a click elsewhere saves, Escape leaves the name as it was. */
function RenameField(props: { tab: Tab }): JSX.Element {
  let input!: HTMLInputElement;
  let done = false;
  const finish = (save: boolean) => {
    if (done) return;
    done = true;
    const { id } = props.tab, before = tabName(props.tab);
    const name = input.value.trim();
    const focused = document.activeElement === input;
    setRenaming(undefined);
    if (focused) terminal(id)?.focus();
    if (!save || !name || name === before) return;
    updateTab(id, { name, named: true });
    report(renameSession(id, name));
  };
  // A tab that was not in front yet hands the focus to its terminal a moment
  // after it opens. Only a click or Tab ends the renaming, not that.
  let clicked = false;
  const onPointerDown = () => { clicked = true; };
  onMount(() => {
    input.focus();
    input.select();
    addEventListener("pointerdown", onPointerDown, { capture: true });
  });
  onCleanup(() => removeEventListener("pointerdown", onPointerDown, { capture: true }));
  return (
    <input ref={input} class="tab-rename" type="text" aria-label="Session name" autocomplete="off" spellcheck={false} value={tabName(props.tab)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter" && !event.isComposing) finish(true);
        else if (event.key === "Escape") finish(false);
      }}
      onBlur={(event) => {
        if (!clicked && (event.relatedTarget as Element | null)?.closest(".xterm")) queueMicrotask(() => input.focus());
        else finish(true);
      }} />
  );
}
