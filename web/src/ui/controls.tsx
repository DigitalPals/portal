import { createEffect, createUniqueId, For, onCleanup, onMount, Show, splitProps, type JSX } from "solid-js";
import { focusPage } from "../lib/focus";
import { Icon, type IconName } from "./Icon";

export function Button(props: JSX.ButtonHTMLAttributes<HTMLButtonElement> & {
  /** primary: the one main action. ghost: no border until hover. */
  variant?: "primary" | "ghost" | "danger";
  icon?: IconName;
  /** Shows a spinner and ignores clicks. Not `disabled`: that would drop the focus. */
  busy?: boolean;
  onClick?: (event: MouseEvent & { currentTarget: HTMLButtonElement }) => void;
}): JSX.Element {
  const [own, rest] = splitProps(props, ["variant", "icon", "busy", "children", "class", "onClick"]);
  return (
    <button type="button" {...rest} class={`btn ${own.class ?? ""}`} data-variant={own.variant} aria-disabled={own.busy || undefined} aria-busy={own.busy || undefined}
      onClick={(event) => { if (own.busy) event.preventDefault(); else own.onClick?.(event); }}>
      <Show when={own.busy} fallback={<Show when={own.icon}>{(name) => <Icon name={name()} />}</Show>}><Spinner /></Show>
      {own.children}
    </button>
  );
}

/** An icon-only button. `label` is its accessible name and its tooltip. */
export function IconButton(props: Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "children"> & { icon: IconName; label: string; size?: number }): JSX.Element {
  const [own, rest] = splitProps(props, ["icon", "label", "size", "class"]);
  return <button type="button" {...rest} class={`icon-btn ${own.class ?? ""}`} aria-label={own.label} title={own.label}><Icon name={own.icon} size={own.size} /></button>;
}

export const Spinner = (): JSX.Element => <span class="spinner" aria-hidden="true" />;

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

/** The search of a page. `/` goes to it from anywhere on the page. */
export function SearchField(props: { value: string; onInput: (value: string) => void; placeholder: string; ref?: (node: HTMLInputElement) => void; onKeyDown?: (event: KeyboardEvent) => void; slash?: boolean }): JSX.Element {
  let input!: HTMLInputElement;
  onMount(() => {
    if (!props.slash) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || document.querySelector("dialog[open]")) return;
      // In the empty field itself the key has nowhere to go, and no search starts with it.
      if (event.target === input ? input.value : (event.target as Element).closest("input, textarea, select")) return;
      event.preventDefault();
      input.focus();
      input.select();
    };
    document.addEventListener("keydown", onKey);
    onCleanup(() => document.removeEventListener("keydown", onKey));
  });
  return (
    <div class="search">
      <Icon name="search" />
      <input ref={(node) => { input = node; props.ref?.(node); }} type="text" role="searchbox" enterkeyhint="go" autocomplete="off" autocapitalize="off" spellcheck={false}
        placeholder={props.placeholder} aria-label={props.placeholder} aria-keyshortcuts={props.slash ? "/" : undefined} value={props.value}
        onInput={(event) => props.onInput(event.currentTarget.value)}
        onKeyDown={(event) => { if (event.key === "Escape" && props.value) { event.preventDefault(); event.stopPropagation(); props.onInput(""); } props.onKeyDown?.(event); }} />
      <Show when={props.value} fallback={<Show when={props.slash}><kbd aria-hidden="true">/</kbd></Show>}><button type="button" class="icon-btn small" aria-label="Clear" onClick={() => { props.onInput(""); input.focus(); }}><Icon name="x" /></button></Show>
    </div>
  );
}

export function EmptyState(props: { icon: IconName; title: string; children?: JSX.Element; actions?: JSX.Element }): JSX.Element {
  return (
    <div class="empty">
      <span class="empty-icon"><Icon name={props.icon} size={22} /></span>
      <h2>{props.title}</h2>
      <Show when={props.children}><p>{props.children}</p></Show>
      <Show when={props.actions}><div class="row">{props.actions}</div></Show>
    </div>
  );
}

/** The top of every page: its name, its search, its actions. Always in the same place, also while the page scrolls. */
export function PageHeader(props: { title: string; search?: JSX.Element; children?: JSX.Element }): JSX.Element {
  // Coming from the palette or a terminal, the focus would be nowhere, or in something hidden.
  onMount(() => setTimeout(() => { const at = document.activeElement; if (at === document.body || !at?.checkVisibility()) focusPage(); }));
  return <header class="page-head"><h1 tabindex={-1}>{props.title}</h1>{props.search}<div class="row">{props.children}</div></header>;
}

/** A key cap. "↵" is drawn, because fonts make it too small to read. */
export const Kbd = (props: { keys: string }): JSX.Element => <kbd>{props.keys === "↵" ? <Icon name="enter" size={12} /> : props.keys}</kbd>;
