import { Match, onMount, Show, Switch, type JSX } from "solid-js";
import type { VaultKey } from "../api/types";
import { closeTab, hostOf, type Tab } from "../data/tabs";
import { address } from "../lib/util";
import { openOverlay } from "../shell/overlays";
import { Button, Spinner } from "../ui/controls";
import { Icon } from "../ui/Icon";
import type { ConnectionState, HostKeyQuestion } from "./connection";
import type { End } from "./runner";

type Of<S extends ConnectionState["status"]> = Extract<ConnectionState, { status: S }>;

export interface PanelActions {
  retry(withoutKey?: boolean): void;
  reconnect(): void;
  answer(accepted: boolean): void;
  startAgain(): void;
}

const ENDS: Record<End, (name: string) => [title: string, text: string]> = {
  refused: () => ["The host did not accept the sign-in", "Check the user name and the key of this host."],
  lost: (name) => [`${name} stopped answering`, "It crashed, went to sleep or lost its network. What ran here has most likely stopped too."],
  closed: (name) => [`${name} closed the connection`, "That happens when it restarts or shuts down."],
  exit: () => ["Session ended", "The shell on the host has stopped."],
};

/** Everything a terminal shows besides its output: connecting, questions, failures, the end. */
export function StatePanel(props: {
  tab: Tab;
  state: ConnectionState;
  /** Connecting or reconnecting takes long enough to say so. */
  slow: boolean;
  /** There is output to read, so nothing may cover it. */
  content: boolean;
  /** Why the session ended; undefined until that is known. */
  end: End | undefined;
  /** The key that failed is locked with another secret; its key file helps. */
  closedKey: VaultKey | undefined;
  actions: PanelActions;
}): JSX.Element {
  const is = <S extends ConnectionState["status"]>(status: S) => (props.state.status === status ? (props.state as Of<S>) : undefined);
  const EditHost = () => (
    <Show when={hostOf(props.tab)}>{(host) => <Button onClick={() => openOverlay({ kind: "host", host: host() })}>Edit host</Button>}</Show>
  );
  return (
    <Switch>
      <Match when={props.state.status === "connecting" && props.slow && !props.content}>
        <div class="term-wait" role="status"><Spinner />Connecting to {props.tab.name}</div>
      </Match>
      <Match when={(props.state.status === "reconnecting" || props.state.status === "connecting") && props.slow}>
        <div class="term-pill" role="status" data-why={is("reconnecting")?.error ? "" : undefined}>
          <Spinner />
          <p>Reconnecting. Typing is paused.<Show when={is("reconnecting")?.error}>{(why) => <span>{why()}</span>}</Show></p>
          <button type="button" class="link" onClick={() => props.actions.reconnect()}>Try now</button>
        </div>
      </Match>
      <Match when={is("verify")}>{(state) => <HostKey name={props.tab.name} question={state().question} answer={(accepted) => props.actions.answer(accepted)} />}</Match>
      <Match when={is("failed")}>
        {(state) => (
          <Card icon="alert" tone="danger" title={state().key ? `The key for ${props.tab.name} can't be used` : `Can't connect to ${props.tab.name}`} label="Connection failed">
            <p>{state().error}</p>
            <p class="mono term-address">{address(props.tab.target)}</p>
            <footer>
              <Button variant="ghost" onClick={() => closeTab(props.tab.id)}>Close tab</Button>
              <span class="grow" />
              <Show when={state().key} fallback={<EditHost />}><Button onClick={() => props.actions.retry(true)}>Continue without the key</Button></Show>
              <Show when={state().key && props.closedKey} fallback={<Button variant="primary" onClick={() => props.actions.retry()}>Try again</Button>}>
                {(key) => <Button variant="primary" icon="key" onClick={() => openOverlay({ kind: "vault-key", reopen: key(), done: () => props.actions.retry() })}>Choose key file</Button>}
              </Show>
            </footer>
          </Card>
        )}
      </Match>
      <Match when={props.end !== undefined && is("ended")}>
        {(state) => (
          <div class="term-ended" role="status">
            <p>
              <strong>{ENDS[props.end!](props.tab.name)[0]}</strong>
              <span>{state().gone ? "Portal no longer has this session." : ENDS[props.end!](props.tab.name)[1]}</span>
            </p>
            <Show when={props.end === "refused"}><EditHost /></Show>
            <Button variant="ghost" onClick={() => closeTab(props.tab.id)}>Close tab</Button>
            <Button variant="primary" onClick={() => props.actions.startAgain()}>New session<kbd>Enter</kbd></Button>
          </div>
        )}
      </Match>
    </Switch>
  );
}

function Card(props: { icon: "alert" | "shield"; tone?: "danger"; title: string; label: string; children: JSX.Element }): JSX.Element {
  let card!: HTMLElement;
  // The card, not a button: someone who is typing must not answer by accident.
  onMount(() => { if (card.closest(".term")!.contains(document.activeElement) || document.activeElement === document.body) card.focus({ preventScroll: true }); });
  return (
    <div class="term-cover">
      <section class="term-card" ref={card} tabindex={-1} role="alertdialog" aria-label={props.label} data-tone={props.tone}>
        <h2><Icon name={props.icon} size={18} />{props.title}</h2>
        {props.children}
      </section>
    </div>
  );
}

const TYPES: Record<string, string> = { "ssh-ed25519": "Ed25519", "ssh-rsa": "RSA", "ecdsa-sha2-nistp256": "ECDSA P-256", "ecdsa-sha2-nistp384": "ECDSA P-384", "ecdsa-sha2-nistp521": "ECDSA P-521" };

function HostKey(props: { name: string; question: HostKeyQuestion; answer: (accepted: boolean) => void }): JSX.Element {
  const changed = () => props.question.old_fingerprint;
  const server = () => `${props.question.host}${props.question.port === 22 ? "" : ":" + props.question.port}`;
  const Print = (row: { label: string; value: string }) => <><dt>{row.label}</dt><dd class="mono">{row.value}</dd></>;
  return (
    <Card icon={changed() ? "alert" : "shield"} tone={changed() ? "danger" : undefined} label="Check the server's key" title={changed() ? `The key of ${props.name} has changed` : `First connection to ${props.name}`}>
      <Show when={changed()} fallback={<p>Portal has not seen this server before. If you know its fingerprint, compare it now.</p>}>
        <p>This is normal after the server was reinstalled. If it was not, someone may be reading along: do not continue before you know why.</p>
      </Show>
      <dl>
        <Print label="Server" value={server()} />
        <Show when={changed()}>{(old) => <Print label="Known key" value={old()} />}</Show>
        <Print label={changed() ? "New key" : `${TYPES[props.question.key_type] ?? props.question.key_type} key`} value={props.question.fingerprint} />
      </dl>
      <footer>
        <small>Portal waits one minute.</small>
        <span class="grow" />
        <Show when={changed()} fallback={<>
          <Button onClick={() => props.answer(false)}>Cancel</Button>
          <Button variant="primary" onClick={() => props.answer(true)}>Trust and connect</Button>
        </>}>
          <Button variant="danger" onClick={() => props.answer(true)}>Trust the new key</Button>
          <Button variant="primary" onClick={() => props.answer(false)}>Don't connect</Button>
        </Show>
      </footer>
    </Card>
  );
}
