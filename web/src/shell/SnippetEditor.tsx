import { untrack, type JSX } from "solid-js";
import { createStore } from "solid-js/store";
import type { Snippet } from "../api/types";
import { plain, same } from "../data/patch";
import { findSnippet, newSnippet, saveSnippet } from "../data/snippets";
import { errorText, isMac } from "../lib/util";
import { Button, Dialog, Field, Kbd, toast } from "../ui";
import { HostPicker } from "./HostPicker";
import { openOverlay } from "./overlays";
import "../styles/snippets.css";

/** Create or edit a snippet. A `snippet` that is not saved yet is a draft to start from. */
export function SnippetEditor(props: { snippet?: Snippet; onClose: () => void }): JSX.Element {
  const draft = untrack(() => newSnippet(props.snippet));
  const saved = findSnippet(draft.id);
  const base = saved && plain(saved);
  const [form, setForm] = createStore({ name: draft.name, command: draft.command, description: draft.description ?? "", tags: draft.tags.join(", "), hosts: draft.host_ids });
  const [errors, setErrors] = createStore<{ name?: string; command?: string }>({});
  let frame!: HTMLDivElement;

  const result = (): Snippet => ({
    ...draft, name: form.name.trim(), command: form.command.trim(), description: form.description.trim() || undefined,
    tags: [...new Set(form.tags.split(",").map((tag) => tag.trim()).filter(Boolean))], host_ids: [...form.hosts],
  });

  const save = () => {
    const next = result();
    setErrors({ name: next.name ? undefined : "Give the snippet a name.", command: next.command ? undefined : "Enter a command." });
    if (errors.name || errors.command) return frame.querySelector<HTMLElement>("[data-invalid] .input")?.focus();
    props.onClose();
    // The change is on screen already and waits when the server is away. When the server refuses it, offer the text back.
    saveSnippet(next, base).catch((error) => toast(errorText(error), { kind: "error", action: { label: "Edit again", run: () => openOverlay({ kind: "snippet", snippet: next }), leads: true } }));
  };
  // Escape or a click beside the dialog should not lose a typed command.
  const close = () => {
    const next = result();
    const changed = base ? !same(next, base) : next.name || next.command;
    props.onClose();
    if (changed) toast("Your changes are not saved.", { action: { label: "Continue editing", run: () => openOverlay({ kind: "snippet", snippet: next }), leads: true } });
  };

  return (
    <Dialog title={base ? "Edit snippet" : "New snippet"} width={600} onClose={close} onSubmit={save} footer={<>
      <span class="start editor-note"><span class="fine-only"><Kbd keys={isMac ? "⌘ Enter" : "Ctrl Enter"} /> saves</span></span>
      <Button onClick={close}>Cancel</Button>
      <Button type="submit" variant="primary">Save snippet</Button>
    </>}>
      <div class="fields" ref={frame} onKeyDown={(event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); save(); } }}>
        <Field label="Name" error={errors.name}>
          {(id) => <input id={id} class="input" autofocus autocomplete="off" value={form.name} placeholder="Restart nginx" onInput={(event) => { setForm("name", event.currentTarget.value); setErrors("name", undefined); }} />}
        </Field>
        <Field label="Command" error={errors.command} hint="Several lines are fine. They run in order.">
          {(id) => <textarea id={id} class="input code editor-command" rows={4} wrap="soft" spellcheck={false} autocapitalize="off" autocomplete="off" value={form.command} placeholder="sudo systemctl restart nginx" onInput={(event) => { setForm("command", event.currentTarget.value); setErrors("command", undefined); }} />}
        </Field>
        <div class="editor-pair">
          <Field label="Description" optional>
            {(id) => <input id={id} class="input" autocomplete="off" value={form.description} onInput={(event) => setForm("description", event.currentTarget.value)} />}
          </Field>
          <Field label="Tags" optional>
            {(id) => <input id={id} class="input" autocomplete="off" autocapitalize="off" value={form.tags} placeholder="nginx, production" onInput={(event) => setForm("tags", event.currentTarget.value)} />}
          </Field>
        </div>
        <div class="field">
          <span class="field-label">Target hosts<span class="field-optional">Optional</span></span>
          <HostPicker label="Target hosts" selected={form.hosts} onChange={(ids) => setForm("hosts", ids)} />
        </div>
      </div>
    </Dialog>
  );
}
