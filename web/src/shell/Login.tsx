import { createSignal, onCleanup, onMount, Show, type JSX } from "solid-js";
import { signIn, signOut, unlock } from "../api/session";
import { unsaved } from "../data/sync";
import { plural } from "../lib/text";
import { errorText } from "../lib/util";
import { Button } from "../ui/controls";

/** "portal" for portal.example.ts.net, an IP address as it is. */
const place = /^[\d.]+$|:/.test(location.hostname) ? location.hostname : location.hostname.split(".")[0];

/** The sign-in page. `locked`: this browser is signed in, and only the passkey is missing. */
export function Login(props: { locked: boolean }): JSX.Element {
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
      await (props.locked ? unlock : signIn)(gone.signal);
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
      <h1>{props.locked ? "Portal is locked" : "Portal"}</h1>
      <p>{props.locked ? "Your passkey opens it where you left off. Your sessions keep running." : `Sign in to ${place} with your passkey.`}</p>
      <Show when={unsaved()}><p role="status">{plural(unsaved(), "change is", "changes are")} not saved yet. {props.locked ? "Unlock" : "Sign in"} to save {unsaved() === 1 ? "it" : "them"}.</p></Show>
      <Button ref={button} variant="primary" icon="passkey" busy={busy()} onClick={start}>{busy() ? "Waiting for your passkey" : props.locked ? "Unlock with passkey" : "Sign in with passkey"}</Button>
      <Show when={props.locked}><Button variant="ghost" onClick={() => void signOut()}>Sign out</Button></Show>
      <p class="gate-error" role="alert">{error()}</p>
      <small>
        <Show when={props.locked} fallback={<>Lost your passkey? Make a new one on the server: <code>sudo python3 portal-installer.py passkey --reset</code> or, without Docker, <code>portal owner-setup --mode reset</code></>}>
          This browser locks when you have been away for a while. You can change that in Settings.
        </Show>
      </small>
    </main>
  );
}
