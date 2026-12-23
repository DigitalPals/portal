import { createSignal, onMount, type JSX } from "solid-js";
import { isMac } from "../lib/util";
import { Button, IconButton } from "../ui/controls";

/** What was written and not sent yet, by session. In memory only: it can hold anything. */
const drafts = new Map<string, string>();
const touch = matchMedia("(pointer: coarse)").matches;

/**
 * A real text field, for more than a word: with suggestions, corrections and dictation of the
 * keyboard, and with lines. The terminal gets it in one piece.
 */
export default function Compose(props: {
  id: string;
  connected: boolean;
  /** `sent` runs once the text is in the terminal; a question can come first. */
  send: (text: string, options: { run: boolean; sent: () => void }) => void;
  files: () => void;
  onClose: () => void;
}): JSX.Element {
  const { id } = props;
  const [text, setText] = createSignal(drafts.get(id) ?? "");
  let field!: HTMLTextAreaElement;
  const write = (next: string) => { setText(next); if (next) drafts.set(id, next); else drafts.delete(id); };
  const send = (run: boolean) => {
    field.focus();
    // Without a text it is just the Enter key.
    if (props.connected && (text() || run)) props.send(text(), { run, sent: () => write("") });
  };
  onMount(() => { field.focus(); field.setSelectionRange(field.value.length, field.value.length); });
  return (
    <section class="term-compose" aria-label="Write a message" onKeyDown={(event) => {
      event.stopPropagation();
      if (event.isComposing) return;
      if (event.key === "Escape") props.onClose();
      else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) send(true);
      else return;
      event.preventDefault();
    }}>
      <textarea ref={field} aria-label="Text for the terminal" placeholder="Write or dictate, then send it at once" rows={2} spellcheck autocapitalize="sentences" autocomplete="on" enterkeyhint="enter"
        value={text()} onInput={(event) => write(event.currentTarget.value)} />
      {/* The keyboard stays open while these are tapped. */}
      <div class="row" on:mousedown={(event: MouseEvent) => event.preventDefault()}>
        <IconButton icon="x" label="Close" onClick={() => props.onClose()} />
        <IconButton icon="paperclip" label="Files" onClick={() => props.files()} />
        <span class="grow" />
        <Button variant="ghost" disabled={!props.connected || !text()} title="Without Enter" onClick={() => send(false)}>Type only</Button>
        <Button variant="primary" icon="arrow-up" disabled={!props.connected} title={touch ? undefined : isMac ? "⌘ Enter" : "Ctrl+Enter"} onClick={() => send(true)}>Send</Button>
      </div>
    </section>
  );
}
