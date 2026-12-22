import { createEffect, createSignal, Match, on, Show, Switch, type JSX } from "solid-js";
import { sync } from "../data/sync";
import { errorText } from "../lib/util";
import { Button, Dialog, Field, Icon, Spinner } from "../ui";
import { defaultDeviceName } from "../vault/manage";
import { refreshVaultDevices, requestVaultAccess, thisDevice, thisDeviceKey, vaultAccess, vaultDevices, vaultProblem } from "../vault/vault";
import { DeviceCode } from "./DeviceCode";
import type { Overlay } from "./overlays";
import { Doubt, DoubtButtons } from "./VaultDoubt";
import "../styles/overlays.css";

/**
 * A host needs a vault key and this browser can't open the vault yet. Ask for
 * access, wait for the approval, and connect as soon as it is there.
 */
export function Unlock(props: Omit<Extract<Overlay, { kind: "unlock" }>, "kind"> & { onClose: () => void }): JSX.Element {
  const [name, setName] = createSignal(defaultDeviceName());
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const proceed = (run: () => void) => { props.onClose(); run(); };
  // When the last key is gone from the vault, the host connects without one.
  createEffect(() => { if (vaultAccess() === "unlocked" || (vaultAccess() === "empty" && !sync.services.vault.payload.keys.length)) proceed(props.retry); });
  // The list has the name and the code of a request made earlier.
  createEffect(on(vaultAccess, (access) => { if (access === "pending") void refreshVaultDevices().catch(() => {}); }));
  // The step that had the focus is gone. The new title says what happens now.
  let content!: HTMLDivElement;
  createEffect(on(vaultAccess, () => setTimeout(() => {
    const title = content.closest("dialog")?.querySelector("h2");
    if (!title || document.activeElement !== document.body) return;
    title.tabIndex = -1;
    title.style.outline = "0";
    title.focus({ preventScroll: true });
  }), { defer: true }));
  const own = () => vaultDevices().find((device) => device.id === thisDevice());

  const doubt = () => vaultAccess() === "doubt";
  const canAsk = () => vaultAccess() === "none" || vaultAccess() === "revoked";
  const ask = async () => {
    if (!canAsk() || busy()) return;
    if (!name().trim()) return void setError("Give this browser a name, so you recognise it.");
    setBusy(true);
    try { await requestVaultAccess(name().trim()); } catch (cause) { setError(errorText(cause)); }
    setBusy(false);
  };
  const title = () => {
    switch (vaultAccess()) {
      case "loading": case "checking": case "empty": return "Checking your vault";
      case "pending": return "Waiting for your approval";
      case "doubt": return "Only a part of your vault opens";
      case "unsupported": return "This browser can't open the vault";
      default: return "Use your vault in this browser";
    }
  };

  return (
    <Dialog title={title()} width={460} onClose={props.onClose} onSubmit={ask} footer={<Show when={!doubt()} fallback={<DoubtButtons autofocus />}>
      <Button variant={canAsk() ? "ghost" : undefined} class={canAsk() ? "start flush" : ""} onClick={() => proceed(props.withoutKey)}>Continue without the key</Button>
      <Show when={canAsk()}><Button type="submit" variant="primary" icon="key" busy={busy()}>Ask for access</Button></Show>
    </Show>}>
      <div class="stack unlock" ref={content}>
        <Switch>
          <Match when={doubt()}><Doubt /></Match>
          <Match when={vaultAccess() === "unsupported"}>
            <p>{props.hostName} signs in with a key from your vault. Private windows and connections without https can't keep a vault key.</p>
          </Match>
          <Match when={vaultAccess() === "pending"}>
            <ol class="steps">
              <li>Open Portal on your computer and go to <strong>Vault</strong>.</li>
              <li>Choose <strong>Check requests</strong> and find <strong>{own()?.device_name ?? name()}</strong>.</li>
              <li>Approve it if the code is the same:<Show when={thisDeviceKey()}>{(key) => <DeviceCode publicKey={key()} />}</Show></li>
            </ol>
            <p class="waiting" role="status"><Spinner />Then {props.hostName} connects by itself.</p>
          </Match>
          <Match when={canAsk()}>
            <p>
              <Show when={vaultAccess() === "revoked"} fallback={<>{props.hostName} signs in with a key from your vault, which this browser can't open yet.</>}>{props.hostName} signs in with a key from your vault. The access of this browser was revoked.</Show>
              {" "}Ask for access here, then approve it in Portal on your computer.
            </p>
            <Show when={vaultProblem()}>{(problem) => <p class="callout" data-tone="warn" role="alert"><Icon name="alert" /><span>{problem()}</span></p>}</Show>
            <Field label="Name of this browser" error={error()}>
              {(id) => <input id={id} class="input" type="text" autofocus autocomplete="off" maxlength={80} value={name()} onInput={(event) => { setName(event.currentTarget.value); setError(undefined); }} />}
            </Field>
          </Match>
          <Match when={true}><p class="waiting" role="status"><Spinner />This takes a moment. Then {props.hostName} connects by itself.</p></Match>
        </Switch>
        <p class="field-hint">
          <Show when={doubt()} fallback="Without the key, the server may ask for a password in the terminal.">
            Decide later? <button type="button" class="link" onClick={() => proceed(props.withoutKey)}>Continue without the key</button>
          </Show>
        </p>
      </div>
    </Dialog>
  );
}
