import { createSignal, onCleanup, onMount, Show, type JSX } from "solid-js";
import { signIn } from "../api/session";
import { unsaved } from "../data/sync";
import { plural } from "../lib/text";
import { errorText } from "../lib/util";
import { Button } from "../ui/controls";

/** "portal" for portal.example.ts.net, an IP address as it is. */
const place = /^[\d.]+$|:/.test(location.hostname) ? location.hostname : location.hostname.split(".")[0];

export function Login(): JSX.Element {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  let button!: HTMLButtonElement;
  // Another tab can sign in while this one still asks for the passkey.
  const gone = new AbortController();
  onCleanup(() => gone.abort());
  const start = async () => {
    setBusy(true);
    setError("");
    try {
      await signIn(gone.signal);
    } catch (cause) {
      if (gone.signal.aborted) return;
      setError(errorText(cause));
      setBusy(false);
      button.focus({ preventScroll: true });
    }
  };
  // Enter signs in. A ring on the only button would just be noise.
  onMount(() => button.focus({ preventScroll: true, focusVisible: false } as FocusOptions));
  return (
    <main class="gate">
      <img src="/icon.svg" alt="" />
      <h1>Portal</h1>
      <p>Sign in to {place} with your passkey.</p>
      <Show when={unsaved()}><p role="status">{plural(unsaved(), "change is", "changes are")} not saved yet. Sign in to save {unsaved() === 1 ? "it" : "them"}.</p></Show>
      <Button ref={button} variant="primary" icon="passkey" busy={busy()} onClick={start}>{busy() ? "Waiting for your passkey" : "Sign in with passkey"}</Button>
      <p class="gate-error" role="alert">{error()}</p>
      <small>Lost your passkey? Make a new one on the server: <code>sudo python3 portal-installer.py passkey --reset</code></small>
    </main>
  );
}
