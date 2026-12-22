import { createEffect, createMemo, createSignal, Match, onCleanup, onMount, Show, Switch, type JSX } from "solid-js";
import { checkSession, guardSignOut, session, type SessionState } from "../api/session";
import "../data/prefs";
import "../lib/install";
import { startSessions } from "../data/sessions";
import { dropUnsaved, online, preload, startSync, unsaved } from "../data/sync";
import { plural } from "../lib/text";
import { Button } from "../ui/controls";
import { Dialog } from "../ui/Dialog";
import { Toasts } from "../ui/toast";
import { startDevices } from "../vault/devices";
import { clearKeys } from "../vault/store";
import { startVault } from "../vault/vault";
import { Login } from "./Login";
import { Shell } from "./Shell";

const check = (): Promise<void> => { preload(); return checkSession(); };

export function App(): JSX.Element {
  const user = createMemo(() => { const now = session(); return now.state === "signed-in" ? now.user.id : undefined; });
  const [leaving, setLeaving] = createSignal<(leave: boolean) => void>();
  const answer = (leave: boolean) => { leaving()?.(leave); setLeaving(undefined); };
  guardSignOut(async () => {
    // A save under way gets a moment to finish.
    for (let wait = 0; wait < 15 && unsaved() && online(); wait++) await new Promise((resolve) => setTimeout(resolve, 100));
    return !unsaved() || new Promise((resolve) => { setLeaving(() => resolve); });
  });
  createEffect(() => { const now = session(); if (now.state === "signed-out" && now.chosen) dropUnsaved(); });
  // Also when the sign-in ended while this page was closed.
  createEffect(() => { if (session().state === "signed-out") clearKeys().catch(() => {}); });
  // The changes made it to the Hub while the question was open.
  createEffect(() => { if (leaving() && !unsaved()) answer(true); });
  onMount(check);
  return (
    <>
      <Show when={user()} keyed fallback={<Gate />}>{(id) => <SignedIn user={id} />}</Show>
      <Show when={leaving()}>
        <Dialog title="Sign out without saving?" onClose={() => answer(false)}
          description={`${plural(unsaved(), "change is", "changes are")} not on your Hub yet. Signing out now loses ${unsaved() === 1 ? "it" : "them"}.`}
          footer={<>
            <Button autofocus onClick={() => answer(false)}>Stay signed in</Button>
            <Button variant="danger" onClick={() => answer(true)}>Sign out</Button>
          </>} />
      </Show>
    </>
  );
}

function SignedIn(props: { user: string }): JSX.Element {
  const stops = [startSync(props.user), startVault(), startDevices(), startSessions()];
  onCleanup(() => stops.forEach((stop) => stop()));
  return <Shell />;
}

/** Everything before the app itself. */
function Gate(): JSX.Element {
  // Messages from the app outlive it: an edit can fail while the sign-in page opens.
  onMount(() => document.querySelector<HTMLElement>(".toasts:has(.toast):not(:popover-open)")?.showPopover());
  return (
    <>
      <Switch>
        <Match when={session().state === "checking"}><Connecting /></Match>
        <Match when={session().state === "signed-out"}><Login /></Match>
        <Match when={session().state === "unreachable"}><Unreachable /></Match>
      </Switch>
      <Toasts />
    </>
  );
}

/** Most checks are done before anyone could read this. */
function Connecting(): JSX.Element {
  const [slow, setSlow] = createSignal(false);
  const timer = setTimeout(() => setSlow(true), 400);
  onCleanup(() => clearTimeout(timer));
  return <Show when={slow()}><main class="gate"><img src="/icon.svg" alt="" /><p role="status">Connecting to your Hub</p></main></Show>;
}

function Unreachable(): JSX.Element {
  const [busy, setBusy] = createSignal(false);
  let timer: ReturnType<typeof setTimeout>;
  let wait = 2000, trying = false, gone = false;
  const attempt = async () => {
    if (trying) return;
    trying = true;
    clearTimeout(timer);
    await check();
    trying = false;
    if (!gone) later();
  };
  const later = () => { timer = setTimeout(attempt, wait); wait = Math.min(30_000, wait * 2); };
  const back = () => { if (document.visibilityState === "visible") void attempt(); };
  later();
  addEventListener("online", back);
  document.addEventListener("visibilitychange", back);
  onCleanup(() => {
    gone = true;
    clearTimeout(timer);
    removeEventListener("online", back);
    document.removeEventListener("visibilitychange", back);
  });
  return (
    <main class="gate">
      <img src="/icon.svg" alt="" />
      <h1>Can't reach your Hub</h1>
      <p>{(session() as Extract<SessionState, { state: "unreachable" }>).message.replace(/^Can't reach your Hub\. /, "")} Portal keeps trying.</p>
      <Button variant="primary" icon="refresh" busy={busy()} onClick={() => { setBusy(true); void attempt().finally(() => setBusy(false)); }}>Try again</Button>
    </main>
  );
}
