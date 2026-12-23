import { createEffect, createUniqueId, For, Show, type JSX } from "solid-js";

// Controls of forms. No first page has one.

/** Label, optional hint and error around one control. The child gets the id. */
export function Field(props: { label: string; hint?: JSX.Element; error?: string; optional?: boolean; children: (id: string) => JSX.Element }): JSX.Element {
  const id = createUniqueId(), note = `${id}-note`;
  let field!: HTMLDivElement;
  // Said again whenever the control gets the focus, not only when the text appears.
  createEffect(() => {
    const control = field.querySelector("#" + id);
    const set = (name: string, value: unknown) => (value ? control?.setAttribute(name, String(value)) : control?.removeAttribute(name));
    set("aria-invalid", Boolean(props.error));
    set("aria-describedby", (props.error || props.hint) && note);
  });
  return (
    <div class="field" ref={field} data-invalid={props.error ? "" : undefined}>
      <label for={id}>{props.label}<Show when={props.optional}><span class="field-optional">Optional</span></Show></label>
      {props.children(id)}
      <Show when={props.error} fallback={<Show when={props.hint}><p class="field-hint" id={note}>{props.hint}</p></Show>}>
        <p class="field-error" id={note} role="alert">{props.error}</p>
      </Show>
    </div>
  );
}

export function Switch(props: { checked: boolean; onChange: (checked: boolean) => void; label: string; id?: string }): JSX.Element {
  return <input type="checkbox" role="switch" class="switch" id={props.id} aria-label={props.label} checked={props.checked} onChange={(event) => props.onChange(event.currentTarget.checked)} />;
}

/** A small set of exclusive choices, shown side by side. */
export function Segmented<T extends string>(props: { value: T; options: { value: T; label: string }[]; onChange: (value: T) => void; label: string }): JSX.Element {
  const name = createUniqueId();
  return (
    <div class="segmented" role="radiogroup" aria-label={props.label}>
      <For each={props.options}>
        {(option) => (
          <label>
            <input type="radio" name={name} checked={props.value === option.value} onChange={() => props.onChange(option.value)} />
            <span>{option.label}</span>
          </label>
        )}
      </For>
    </div>
  );
}
