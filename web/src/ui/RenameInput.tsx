import type { JSX } from "solid-js";

/**
 * A name edited in place, with the same size as the text it replaces. Enter and
 * leaving the field save, Escape cancels. `byKey` tells the owner to return the focus.
 */
export function RenameInput(props: { value: string; label: string; maxLength?: number; onSave: (name: string, byKey: boolean) => void; onCancel: () => void }): JSX.Element {
  let done = false;
  const finish = (run: () => void) => { if (!done) { done = true; run(); } };
  return (
    <input class="rename" aria-label={props.label} value={props.value} maxlength={props.maxLength} spellcheck={false} autocomplete="off"
      ref={(node) => queueMicrotask(() => { node.focus(); node.select(); })}
      onKeyDown={(event) => {
        if (event.isComposing) return;
        const { value } = event.currentTarget;
        if (event.key === "Enter") finish(() => props.onSave(value.trim(), true));
        else if (event.key === "Escape") finish(props.onCancel);
        else return;
        event.preventDefault();
      }}
      onBlur={(event) => { const value = event.currentTarget.value.trim(); finish(() => props.onSave(value, false)); }} />
  );
}
