import { createEffect, createMemo, createSignal, Match, onCleanup, onMount, Show, Switch, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import { checkSession, guardSignOut, session, type SessionState } from "../api/session";
import "../data/prefs";
import "../lib/install";
import { startFacts } from "../data/hosts";
import { startSessions } from "../data/sessions";
import { dropUnsaved, online, preload, startSync, unsaved } from "../data/sync";
import { uploading } from "../lib/underway";
import { Button } from "../ui/controls";
import { didNotOpen, whenIdle } from "../ui/late";
import { Resting } from "../ui/resting";
import { forgetMessages, Toasts } from "../ui/toast";
import { clearKeys } from "../vault/store";
import { startVault } from "../vault/vault";
import { Login } from "./Login";
import { Overlays } from "./Overlays";
import { createParts } from "./parts";
import { Shell } from "./Shell";

const check = (): Promise<void> => { preload(); return checkSession(); };
const isLocked = () => session().state === "locked";
const late = createParts({ leaving: () => import("./Leaving").then((file) => file.Leaving) });

export function App(): JSX.Element {
  const user = createMemo(() => { const now = session(); return "user" in now ? now.user.id : undefined; });
  const [leaving, setLeaving] = createSignal<(leave: boolean) => void>();
  const answer = (leave: boolean) => { leaving()?.(leave); setLeaving(undefined); };
  guardSignOut(async () => {
    // A save under way gets a moment to finish. Behind the lock nothing is under way.
    for (let wait = 0; wait < 15 && unsaved() && online() && !isLocked(); wait++) await new Promise((resolve) => setTimeout(resolve, 100));
    if (!unsaved() && !uploading()) return true;
    return late.load("leaving").then(() => new Promise<boolean>((resolve) => { setLeaving(() => resolve); }), (error) => { didNotOpen(error); return false; });
  });
  createEffect<string>((before) => {
    const now = session();
    if (now.state === "signed-out") {
      if (now.chosen) dropUnsaved();
      if (before === "locked") forgetMessages();
    }
    return now.state;
  }, "");
  // Also when the sign-in ended or locked while this page was closed.
  createEffect(() => { if (/out|lock/.test(session().state)) clearKeys().catch(() => {}); });
  onMount(() => {
    void check();
    whenIdle(() => {
      late.prefetch();
      import("../data/away").then((file) => file.watchUse()).catch(() => {});
    });
  });
  return (
    <>
      <Show when={user()} keyed fallback={<Gate />}>{(id) => <SignedIn user={id} />}</Show>
      <Show when={leaving()}><Dynamic component={late.get("leaving")} answer={answer} /></Show>
    </>
  );
}

/** A lock stops the app and takes it out of the page. Only an open dialog waits, because of what is typed in it. */
function SignedIn(props: { user: string }): JSX.Element {
  return (
    <>
      <Show when={!isLocked()} fallback={<Gate />}><Running user={props.user} /></Show>
      <Resting.Provider value={isLocked}><Overlays /></Resting.Provider>
    </>
  );
}

function Running(props: { user: string }): JSX.Element {
  const stops = [startSync(props.user), startVault(), startSessions(), startFacts()];
  onCleanup(() => stops.forEach((stop) => stop(isLocked())));
  return <Shell />;
}

/** Everything before the app itself, and the lock. */
function Gate(): JSX.Element {
  return (
    <>
      <Switch>
        <Match when={session().state === "checking"}><Connecting /></Match>
        <Match when={session().state === "unreachable"}><Unreachable /></Match>
        <Match when={true}><Login locked={isLocked()} /></Match>
      </Switch>
      {/* A message can name what is behind the lock, so it waits. */}
      <Show when={!isLocked()}><Toasts /></Show>
    </>
  );
}

/** Most checks are done before anyone could read this. */
function Connecting(): JSX.Element {
  const [slow, setSlow] = createSignal(false);
  const timer = setTimeout(() => setSlow(true), 400);
  onCleanup(() => clearTimeout(timer));
  return <Show when={slow()}><main class="gate"><img src="/icon.svg" alt="" /><p role="status">Connecting to Portal</p></main></Show>;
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
      <h1>Can't reach Portal</h1>
      <p>{(session() as Extract<SessionState, { state: "unreachable" }>).message.replace(/^Can't reach Portal\. /, "")} Portal keeps trying.</p>
      <Button variant="primary" icon="refresh" busy={busy()} onClick={() => { setBusy(true); void attempt().finally(() => setBusy(false)); }}>Try again</Button>
    </main>
  );
}
