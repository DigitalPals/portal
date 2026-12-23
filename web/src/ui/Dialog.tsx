import { createEffect, createUniqueId, onCleanup, onMount, Show, useContext, type JSX } from "solid-js";
import { Icon } from "./Icon";
import { Resting } from "./resting";
import { frontDialog, settle } from "./toast";

const homes = new WeakMap<Element, Element>();
/**
 * Everything outside a modal dialog is dead, also messages that are drawn over it. So they live in the one in front.
 * To be called when one has opened, and while one that closes is still in the page.
 */
function takeMessages(): void {
  const front = frontDialog();
  for (const messages of document.querySelectorAll(".messages")) {
    if (!homes.has(messages)) homes.set(messages, messages.parentElement!);
    const home = homes.get(messages)!, to = front ?? home;
    // The page that these were made for is gone, after a lock for example. The new one has its own.
    if (!home.isConnected) { messages.remove(); continue; }
    if (messages.parentElement === to) continue;
    const shown = messages.querySelector<HTMLElement>(":popover-open");
    to.append(messages);
    shown?.showPopover();
  }
  settle(true);
}

/**
 * The bare modal <dialog>. Focus trapping, Escape and the inert background come
 * from the browser. Mount it to open it; unmount it in `onClose`. Focus goes back
 * to where it was, also when the owner unmounts it without closing.
 */
export function Modal(props: { class: string; label?: string; labelledBy?: string; describedBy?: string; /** A question that needs an answer. */ alert?: boolean; style?: JSX.CSSProperties; onClose: () => void; children: JSX.Element }): JSX.Element {
  let dialog!: HTMLDialogElement;
  let pressedBackdrop = false;
  let gone = false;
  let field: Element | null;
  let caret: number | null = null;
  let inside: HTMLElement | undefined;
  const resting = useContext(Resting);
  onMount(() => {
    field = document.activeElement;
    if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) caret = field.selectionStart;
  });
  // Nothing can lie over an open dialog, so to rest it really closes, and at once instead of fading.
  createEffect(() => {
    dialog.style.transition = resting() ? "none" : "";
    if (resting()) {
      inside = document.activeElement as HTMLElement;
      dialog.close();
    } else {
      dialog.showModal();
      if (dialog.contains(inside!)) inside!.focus();
    }
    takeMessages();
  });
  onCleanup(() => {
    gone = true;
    dialog.close();
    takeMessages();
    // Chromium gives the focus back to a text field, but loses its caret when the
    // dialog leaves the page in the same moment: Ctrl+A would select the page.
    if (caret !== null && field === document.activeElement) (field as HTMLInputElement).setSelectionRange(caret, caret);
  });
  return (
    <dialog
      ref={dialog} class={props.class} role={props.alert ? "alertdialog" : undefined} aria-label={props.label} aria-labelledby={props.labelledBy} aria-describedby={props.describedBy} style={props.style}
      onClose={() => { if (!gone && !resting()) props.onClose(); }}
      onPointerDown={(event) => { pressedBackdrop = event.target === dialog; }}
      onClick={(event) => { if (pressedBackdrop && event.target === dialog) dialog.close(); }}
    >{props.children}</dialog>
  );
}

/** A titled dialog. Put `autofocus` on the first field. With `onSubmit` the content is a form and Enter submits it. */
export function Dialog(props: {
  title: string;
  description?: JSX.Element;
  onClose: () => void;
  onSubmit?: () => void;
  footer?: JSX.Element;
  /** Default 440px. */
  width?: number;
  alert?: boolean;
  children?: JSX.Element;
}): JSX.Element {
  const id = createUniqueId();
  const body = () => (
    <>
      <header class="dialog-head">
        <h2 id={id}>{props.title}</h2>
        <button type="button" class="icon-btn" aria-label="Close" onClick={(event) => event.currentTarget.closest("dialog")!.close()}><Icon name="x" /></button>
      </header>
      <div class="dialog-body">
        <Show when={props.description}><p class="dialog-lead" id={`${id}-lead`}>{props.description}</p></Show>
        {props.children}
      </div>
      <Show when={props.footer}><footer class="dialog-foot">{props.footer}</footer></Show>
    </>
  );
  return (
    <Modal class="dialog" labelledBy={id} describedBy={props.description ? `${id}-lead` : undefined} alert={props.alert} style={{ "--dialog-width": `${props.width ?? 440}px` }} onClose={() => props.onClose()}>
      <Show when={props.onSubmit} fallback={<div class="dialog-frame">{body()}</div>}>
        <form class="dialog-frame" novalidate onSubmit={(event) => { event.preventDefault(); props.onSubmit!(); }}>{body()}</form>
      </Show>
    </Modal>
  );
}
