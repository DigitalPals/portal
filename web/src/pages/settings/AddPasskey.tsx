import { createEffect, createSignal, For, Match, on, onCleanup, Show, Switch, type JSX } from "solid-js";
import { api } from "../../api/http";
import { report } from "../../shell/actions";
import { Button, Dialog, Field, Icon, Spinner } from "../../ui";
import { createAdding, type Step } from "./adding";

const STEPS: { step: Step; title: string; text: string }[] = [
  { step: "confirm", title: "Show a passkey that works", text: "So that nobody else can add one." },
  { step: "make", title: "Make the new one", text: "Save it in another place than the first: another password manager, your phone or a security key." },
  { step: "vault", title: "Let it open your vault", text: "Your browser may ask for the new passkey once more." },
];

/** One dialog for the whole way to a real spare. */
export function AddPasskey(props: { onAdded: () => void; onClose: () => void }): JSX.Element {
  const gone = new AbortController();
  onCleanup(() => gone.abort());
  const adding = createAdding(() => props.onAdded(), gone.signal);
  const [name, setName] = createSignal<string>();
  const at = () => STEPS.findIndex((item) => item.step === adding.step());
  const done = () => adding.step() === "done";
  // The button that had the focus is replaced by the next one.
  createEffect(on([done, adding.weak], () => queueMicrotask(() => document.querySelector<HTMLElement>("dialog[open] [type=submit]")?.focus({ preventScroll: true })), { defer: true }));
  const close = () => {
    const { id, name: given } = adding.added() ?? {};
    const chosen = name()?.trim();
    props.onClose();
    if (id && chosen && chosen !== given) report(api("PATCH", `/api/account/passkeys/${id}`, { name: chosen }).then(() => props.onAdded()));
  };
  return (
    <Dialog title={done() ? "Your new passkey is ready" : "Add a passkey"} width={480} onClose={close} onSubmit={() => { if (done()) close(); else if (!adding.busy()) void (adding.weak() ? adding.again() : adding.go()); }}
      footer={
        <Switch>
          <Match when={done()}><Button type="submit" variant="primary">Done</Button></Match>
          <Match when={adding.weak()}>
            <Button onClick={() => void adding.keep()} busy={adding.busy()}>Use it to sign in only</Button>
            <Button type="submit" variant="primary" icon="passkey">Try another place</Button>
          </Match>
          <Match when={true}>
            <Show when={adding.step() === "vault" && adding.error()} fallback={<Button onClick={close}>Cancel</Button>}><Button onClick={adding.finish}>Not now</Button></Show>
            <Button type="submit" variant="primary" icon="passkey" autofocus busy={adding.busy()}>{adding.busy() ? "Waiting for your passkey" : adding.error() ? "Try again" : "Continue"}</Button>
          </Match>
        </Switch>
      }>
      <Switch>
        <Match when={done()}>
          <Show when={adding.opens()} fallback={
            <p class="callout" data-tone="warn"><Icon name="alert" /><span>It signs you in, but it can't open your vault. Don't count on it as a spare for your keys.</span></p>
          }>
            <p class="muted">It signs you in and opens your vault, also when you lose the other one.</p>
          </Show>
          <div class="fields passkey-name">
            <Field label="Name" hint="So you know later where it is.">
              {(id) => <input id={id} class="input" autocomplete="off" maxlength={60} value={name() ?? adding.added()!.name} onInput={(event) => setName(event.currentTarget.value)} />}
            </Field>
          </div>
        </Match>
        <Match when={adding.weak()}>
          <p class="callout" data-tone="warn"><Icon name="passkey" /><span>This passkey can sign in, but it can't open your vault. Portal has not saved it. Try Google Password Manager, iCloud Keychain, 1Password or a security key.</span></p>
          <p class="muted">You can delete it from where you saved it.</p>
        </Match>
        <Match when={true}>
          <ol class="steps">
            <For each={STEPS}>
              {(item, index) => (
                <li data-state={index() < at() ? "done" : index() === at() ? "now" : undefined} aria-current={index() === at() ? "step" : undefined}>
                  <span class="step-mark" aria-hidden="true"><Show when={index() < at()} fallback={<Show when={index() === at() && adding.busy()} fallback={index() + 1}><Spinner /></Show>}><Icon name="check" size={13} /></Show></span>
                  <div><strong>{item.title}</strong><p>{item.text}</p></div>
                </li>
              )}
            </For>
          </ol>
        </Match>
      </Switch>
      <p class="field-error step-error" role="alert">{adding.error()}</p>
    </Dialog>
  );
}
