import { createSignal, Show, type JSX } from "solid-js";
import { errorText } from "../lib/util";
import { Button, Dialog, type IconName } from "../ui";

export interface Question {
  title: string;
  text: string;
  /** The safe answer. It has the focus, so a stray Enter changes nothing. */
  no: string;
  yes: string;
  icon?: IconName;
  /** Nothing is lost with a "yes". */
  safe?: boolean;
  /** Runs while the question is still open; an error shows in it. */
  run: () => Promise<void>;
}

/** Asks before something that cannot be undone, or that needs a thought. */
export function Ask(props: Question & { onClose: () => void }): JSX.Element {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const yes = async () => {
    setBusy(true);
    setError("");
    try {
      await props.run();
      props.onClose();
    } catch (cause) {
      setError(errorText(cause));
      setBusy(false);
    }
  };
  return (
    <Dialog title={props.title} description={props.text} alert onClose={props.onClose} footer={<>
      <Button autofocus onClick={props.onClose}>{props.no}</Button>
      <Button variant={props.safe ? "primary" : "danger"} icon={props.icon} busy={busy()} onClick={yes}>{props.yes}</Button>
    </>}>
      <Show when={error()}><p class="field-error" role="alert">{error()}</p></Show>
    </Dialog>
  );
}
