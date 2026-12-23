import { createSignal, onCleanup, onMount, type JSX } from "solid-js";
import { isMac } from "../lib/util";
import { Button, IconButton } from "../ui/controls";
import { draftOf, keepDraft } from "./drafts";

const touch = matchMedia("(pointer: coarse)").matches;

export interface TextBox {
  focus(): void;
  /** At the caret. */
  insert(text: string): void;
}

/**
 * A real text field, for more than a word: with suggestions, corrections and dictation of the
 * keyboard, and with lines. The terminal gets it in one piece.
 */
export default function Compose(props: {
  id: string;
  /** Else somebody is writing in another terminal, and goes on there. */
  inUse: boolean;
  connected: boolean;
  /** `sent` runs once the text is in the terminal; a question can come first. */
  send: (text: string, options: { run: boolean; sent: () => void }) => void;
  files: () => void;
  onClose: () => void;
  /** Takes pasted files and images, which a text field has no place for. */
  take: (data: DataTransfer | null) => boolean;
  /** `undefined` once it is gone. */
  ref: (box: TextBox | undefined) => void;
}): JSX.Element {
  const { id } = props;
  const [text, setText] = createSignal(draftOf(id));
  let field!: HTMLTextAreaElement;
  const write = (next: string) => { setText(next); keepDraft(id, next); };
  const send = (run: boolean) => {
    field.focus();
    // Without a text it is just the Enter key.
    if (props.connected && (text() || run)) props.send(text(), { run, sent: () => write("") });
  };
  onMount(() => {
    if (props.inUse) field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
    props.ref({
      focus: () => field.focus(),
      insert: (more) => { field.setRangeText(more, field.selectionStart, field.selectionEnd, "end"); write(field.value); },
    });
  });
  onCleanup(() => props.ref(undefined));
  return (
    <section class="term-compose" aria-label="Write a message" onKeyDown={(event) => {
      event.stopPropagation();
      if (event.isComposing) return;
      if (event.key === "Escape") props.onClose();
      else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) send(true);
      else return;
      event.preventDefault();
    }}>
      <textarea ref={field} aria-label="Text for the terminal" placeholder="Write or dictate a message" rows={2} spellcheck autocapitalize="sentences" autocomplete="on" enterkeyhint="enter"
        value={text()} onInput={(event) => write(event.currentTarget.value)} onPaste={(event) => { if (props.take(event.clipboardData)) event.preventDefault(); }} />
      {/* The keyboard stays open while these are tapped. */}
      <div class="row" on:mousedown={(event: MouseEvent) => event.preventDefault()}>
        <IconButton icon="x" label="Close" onClick={() => props.onClose()} />
        <IconButton icon="folder" label="Files" onClick={() => props.files()} />
        <span class="grow" />
        <Button variant="ghost" disabled={!props.connected || !text()} title="Without Enter" onClick={() => send(false)}>Type only</Button>
        <Button variant="primary" icon="arrow-up" disabled={!props.connected} title={touch ? undefined : isMac ? "⌘ Enter" : "Ctrl+Enter"} onClick={() => send(true)}>Send</Button>
      </div>
    </section>
  );
}
