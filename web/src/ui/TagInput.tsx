import { createSignal, createUniqueId, For, type JSX } from "solid-js";
import { Icon } from "./Icon";

/** Tags as chips. Enter or a comma adds one, Backspace takes the last one back into the field. */
export function TagInput(props: { tags: string[]; onChange: (tags: string[]) => void; id?: string; placeholder?: string; suggestions?: string[] }): JSX.Element {
  const list = createUniqueId();
  const [text, setText] = createSignal("");
  let input!: HTMLInputElement;
  const add = (value: string) => {
    const next = [...props.tags];
    for (const tag of value.split(",").map((part) => part.trim())) if (tag && !next.includes(tag)) next.push(tag);
    setText("");
    if (next.length !== props.tags.length) props.onChange(next);
  };
  const remove = (tag: string) => { props.onChange(props.tags.filter((item) => item !== tag)); input.focus(); };
  return (
    <div class="input tag-input" onPointerDown={(event) => { if (event.target === event.currentTarget) { event.preventDefault(); input.focus(); } }}>
      <For each={props.tags}>
        {(tag) => <span class="tag">{tag}<button type="button" aria-label={`Remove ${tag}`} tabindex={-1} onClick={() => remove(tag)}><Icon name="x" size={12} /></button></span>}
      </For>
      <input ref={input} id={props.id} type="text" list={list} autocomplete="off" autocapitalize="off" spellcheck={false}
        placeholder={props.tags.length ? undefined : props.placeholder} value={text()}
        onInput={(event) => {
          const value = event.currentTarget.value;
          // Picking a suggestion replaces the whole text at once.
          if (value.includes(",") || (event as InputEvent).inputType === "insertReplacementText") add(value);
          else setText(value);
        }}
        onKeyDown={(event) => {
          if (event.isComposing) return;
          if (event.key === "Enter" && text().trim() && !event.ctrlKey && !event.metaKey) { event.preventDefault(); add(text()); }
          else if (event.key === "Backspace" && !text() && props.tags.length) { event.preventDefault(); setText(props.tags.at(-1)!); props.onChange(props.tags.slice(0, -1)); }
        }}
        onBlur={() => add(text())} />
      <datalist id={list}><For each={props.suggestions?.filter((tag) => !props.tags.includes(tag))}>{(tag) => <option value={tag} />}</For></datalist>
    </div>
  );
}
