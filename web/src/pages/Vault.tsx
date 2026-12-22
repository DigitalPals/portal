import { createEffect, createMemo, createSignal, For, Match, on, onCleanup, Show, Switch, type JSX } from "solid-js";
import type { Host, VaultEnrollment, VaultKey } from "../api/types";
import { defaultKeyId, setDefaultKey } from "../data/connect";
import { clock } from "../data/sessions";
import { refresh, sync } from "../data/sync";
import { focusBeside } from "../lib/arrows";
import { byName, day, keyType, plural } from "../lib/text";
import { ago, errorText } from "../lib/util";
import { report } from "../shell/actions";
import { DeviceCode } from "../shell/DeviceCode";
import { openOverlay } from "../shell/overlays";
import { Doubt, DoubtButtons } from "../shell/VaultDoubt";
import { Button, createMenu, Dialog, EmptyState, Field, Icon, IconButton, PageHeader, RenameInput, Spinner, toast, type IconName, type MenuItem } from "../ui";
import { approveDevice, defaultDeviceName, deleteVaultKey, hostsUsingKey, renameVaultKey } from "../vault/manage";
import * as vault from "../vault/vault";
import "../styles/overlays.css";
import "../styles/vault.css";

const names = (hosts: Host[], most = 6) => hosts.slice(0, most).map((host) => host.name).join(", ") + (hosts.length > most ? ` and ${hosts.length - most} more` : "");
const copy = (text: string, what: string) => report(navigator.clipboard.writeText(text).then(() => toast(`Copied the ${what}`, { kind: "ok" })));
const own = () => vault.vaultDevices().find((device) => device.id === vault.thisDevice());
/** What had the focus can go away with its row or its step. The first of these that is there takes over. */
const refocus = (...selectors: string[]) => setTimeout(() => {
  if (document.activeElement !== document.body) return;
  for (const selector of [...selectors, ".vault-status h2"]) {
    const next = document.querySelector<HTMLElement>(selector);
    if (next) return next.focus({ preventScroll: true });
  }
});

export default function Vault(): JSX.Element {
  const keys = createMemo(() => sync.services.vault.payload.keys.toSorted(byName));
  const passwords = () => sync.services.vault.payload.secrets?.length ?? 0;
  const open = () => vault.vaultAccess() === "unlocked";
  // Portal desktop makes the vault. Before that nobody could approve this browser.
  const missing = () => !open() && !keys().length && !passwords() && !vault.vaultDevices().some((device) => device.status === "approved");
  const add = () => openOverlay({ kind: "vault-key" });

  // Requests come from other devices, and nothing pushes the list.
  const [listed, setListed] = createSignal(false);
  const [listError, setListError] = createSignal<string>();
  const list = () => vault.refreshVaultDevices().then(() => setListError(undefined), (error) => setListError(errorText(error))).finally(() => setListed(true));
  createEffect(on(vault.vaultAccess, () => void list()));
  const timer = setInterval(() => { if (document.visibilityState === "visible") void list(); }, 10_000);
  onCleanup(() => clearInterval(timer));

  return (
    <div class="page">
      <div class="page-inner narrow">
        <PageHeader title="Vault"><Show when={open() && keys().length > 0}><Button variant="primary" icon="plus" onClick={add}>Add key</Button></Show></PageHeader>
        <Show when={sync.ready && listed() && vault.vaultAccess() !== "loading"} fallback={
          <Show when={sync.error && !sync.ready} fallback={<div class="loading" aria-busy="true"><div class="skeleton vault-status-skeleton" /><div class="section"><div class="section-title">Keys</div><div class="skeleton vault-rows-skeleton" /></div></div>}>
            <EmptyState icon="alert" title="Can't load your vault" actions={<Button icon="refresh" onClick={() => void refresh()}>Try again</Button>}>{sync.error}</EmptyState>
          </Show>
        }>
          <Show when={!missing()} fallback={<NoVault />}>
            <Status />
            <Requests />
            <section class="section">
              <h2 class="section-title">Keys<Show when={keys().length}><span class="muted">{keys().length}</span></Show></h2>
              <Show when={keys().length > 0} fallback={
                <div class="rows"><p class="vault-none">The vault has no keys yet.</p></div>
              }>
                <ul class="rows"><For each={keys()}>{(key) => <KeyRow key={key} />}</For></ul>
              </Show>
              <Show when={passwords()}><p class="vault-note">The vault also holds {plural(passwords(), "remote desktop password")} for the desktop app.</p></Show>
            </section>
            <Show when={listError() && !vault.vaultDevices().length}><p class="vault-note" role="status">The list of devices is not available. {listError()}</p></Show>
            <Devices />
          </Show>
        </Show>
      </div>
    </div>
  );
}

function Block(props: { /** Without an icon it is busy. */ icon?: IconName; tone?: "ok" | "warn" | "danger"; title: string; text?: JSX.Element; children?: JSX.Element; side?: JSX.Element }): JSX.Element {
  return (
    <section class="vault-status" aria-live="polite">
      <span class="vault-icon" data-tone={props.tone}><Show when={props.icon} fallback={<Spinner />}>{(name) => <Icon name={name()} size={18} />}</Show></span>
      <div class="vault-text"><h2 tabindex={-1}>{props.title}</h2><Show when={props.text}><p>{props.text}</p></Show>{props.children}</div>
      <Show when={props.side}><div class="vault-side">{props.side}</div></Show>
    </section>
  );
}

const NoVault = (): JSX.Element => (
  <Block icon="key" title="You have no vault yet" text="The vault keeps your SSH keys on the Hub, encrypted, so every device you approve can sign in with them. Portal desktop creates it; a browser can't.">
    <ol class="steps">
      <li>Open Portal on your computer and go to Vault.</li>
      <li>Choose Add Key and save your first key.</li>
      <li>Come back here and ask for access.</li>
    </ol>
  </Block>
);

/** What this browser may do with the vault, in one place. */
function Status(): JSX.Element {
  const [busy, setBusy] = createSignal(false);
  const [leaving, setLeaving] = createSignal(false);
  const act = (work: Promise<void>) => { setBusy(true); report(work.finally(() => setBusy(false))); };
  createEffect(on(vault.vaultAccess, () => { setLeaving(false); refocus(); }, { defer: true }));
  const approval = () => (own()?.approved_at ? `Approved as ${own()!.device_name}, ${day(own()!.approved_at!)}.` : "");
  const leave = () => <Button variant="ghost" onClick={() => setLeaving(true)}>Remove access</Button>;
  return (
    <>
      <Switch>
        <Match when={vault.vaultAccess() === "unlocked"}>
          <Block icon="check" tone="ok" title="The vault is open in this browser" text={`Hosts can sign in with your keys. ${approval()}`} side={leave()} />
        </Match>
        <Match when={vault.vaultAccess() === "empty"}>
          <Block icon="check" tone="ok" title="This browser is approved" side={leave()}
            text="Add your first key in Portal on your computer: go to Vault and choose Add Key. This browser then opens the vault by itself." />
        </Match>
        <Match when={vault.vaultAccess() === "checking"}>
          <Block title="Checking your vault" text="This browser tries its access on everything in the vault. That takes a moment." />
        </Match>
        <Match when={vault.vaultAccess() === "doubt"}>
          <Block icon="alert" tone="warn" title="Only a part of your vault opens"><Doubt /><div class="row vault-decide"><DoubtButtons /></div></Block>
        </Match>
        <Match when={vault.vaultAccess() === "pending"}>
          <Block icon="device" tone="warn" title="Waiting for your approval" text="Approve this browser on a device that already has the vault. This page opens the vault by itself after that."
            side={<Button variant="ghost" busy={busy()} onClick={() => act(vault.forgetVaultAccess())}>Cancel request</Button>}>
            <ol class="steps">
              <li>Open Portal on your computer and go to Vault.</li>
              <li>Choose Check requests and find <strong>{own()?.device_name ?? "this browser"}</strong>.</li>
              <li>Approve it if the code is the same:<Show when={vault.thisDeviceKey()}>{(key) => <DeviceCode publicKey={key()} />}</Show></li>
            </ol>
          </Block>
        </Match>
        <Match when={vault.vaultAccess() === "unsupported"}>
          <Block icon="lock" title="This browser can't open the vault" text="Private windows and connections without https can't keep a vault key. You can still connect: the server then asks for your password in the terminal." />
        </Match>
        <Match when={vault.vaultAccess() === "revoked"}>
          <Block icon="lock" tone="danger" title="This browser has no access any more" text="Its access to the vault was revoked. If that was not your doing, look at the devices below. To use your keys here again, ask again.">
            <Ask label="Ask again" />
          </Block>
        </Match>
        <Match when={true}>
          <Block icon="lock" title="Use your keys in this browser" text="The vault keeps your SSH keys on the Hub, encrypted; the Hub itself can't read them. Ask for access here, then approve this browser in Portal on your computer.">
            <Show when={vault.vaultProblem()}>{(problem) => <p class="callout" data-tone="warn" role="alert"><Icon name="alert" /><span>{problem()}</span></p>}</Show>
            <Ask label="Ask for access" />
          </Block>
        </Match>
      </Switch>
      <Show when={leaving()}>
        <Dialog title="Remove access from this browser?" onClose={() => setLeaving(false)}
          description="Hosts that use a vault key then ask for a password here, until another device approves this browser again. Your keys stay in the vault."
          footer={<>
            <Button autofocus onClick={() => setLeaving(false)}>Keep access</Button>
            <Button variant="danger" busy={busy()} onClick={() => { setLeaving(false); act(vault.forgetVaultAccess()); }}>Remove access</Button>
          </>} />
      </Show>
    </>
  );
}

function Ask(props: { label: string }): JSX.Element {
  const [name, setName] = createSignal(defaultDeviceName());
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const ask = async (event: Event) => {
    event.preventDefault();
    if (!name().trim()) return setError("Give this browser a name, so you recognise it.");
    setBusy(true);
    setError("");
    try {
      await vault.requestVaultAccess(name().trim());
    } catch (cause) {
      setError(errorText(cause));
      setBusy(false);
    }
  };
  return (
    <form class="vault-ask" onSubmit={ask}>
      <Field label="Name of this browser" error={error()}>
        {(id) => <input id={id} class="input" autocomplete="off" maxlength={80} value={name()} onInput={(event) => { setName(event.currentTarget.value); setError(""); }} />}
      </Field>
      <Button type="submit" variant="primary" icon="key" busy={busy()}>{props.label}</Button>
    </form>
  );
}

function KeyRow(props: { key: VaultKey }): JSX.Element {
  const menu = createMenu();
  const [mode, setMode] = createSignal<"rename" | "delete">();
  const [newName, setNewName] = createSignal<string>();
  const hosts = createMemo(() => hostsUsingKey(props.key.id));
  const isDefault = () => defaultKeyId() === props.key.id;
  let row!: HTMLLIElement;
  let more!: HTMLButtonElement;
  const rename = async (name: string, byKey: boolean) => {
    setMode(undefined);
    if (byKey) more.focus({ preventScroll: true });
    if (!name || name === props.key.name) return;
    setNewName(name);
    try { await renameVaultKey(props.key.id, name); } catch (error) { toast(`Not renamed. ${errorText(error)}`, { kind: "error" }); }
    setNewName(undefined);
  };
  const items = (): MenuItem[] => [
    { label: "Copy public key", icon: "copy", disabled: !props.key.public_key, onSelect: () => copy(props.key.public_key!, "public key") },
    { label: "Copy fingerprint", icon: "passkey", disabled: !props.key.fingerprint, onSelect: () => copy(props.key.fingerprint!, "fingerprint") },
    { label: "Use as default here", icon: "key", disabled: isDefault(), onSelect: () => { setDefaultKey(props.key.id); toast(`${props.key.name} is the default key in this browser`, { kind: "ok" }); } },
    { label: "Rename", icon: "pencil", onSelect: () => setMode("rename") },
    "separator",
    { label: "Delete", icon: "trash", danger: true, onSelect: () => setMode("delete") },
  ];
  return (
    <li class="vault-key" ref={row} onContextMenu={(event) => { if (!mode()) menu.open(event, items()); }}>
      <span class="vault-icon"><Icon name="key" size={16} /></span>
      <div class="lines">
        <Show when={mode() === "rename"} fallback={
          <span class="vault-name"><strong title={props.key.name}>{newName() ?? props.key.name}</strong><Show when={isDefault()}><span class="badge" title="Signs in to hosts that name no key of their own, from this browser.">Default</span></Show></span>
        }>
          <RenameInput label="Key name" value={props.key.name} maxLength={120} onSave={rename} onCancel={() => { setMode(undefined); more.focus({ preventScroll: true }); }} />
        </Show>
        <span class="vault-print">{keyType(props.key.algorithm)}<Show when={props.key.fingerprint}>{(print) => <button type="button" class="mono" title={`${print()}\nClick to copy`} aria-label={`Copy fingerprint ${print()}`} onClick={() => copy(print(), "fingerprint")}>{print()}</button>}</Show></span>
      </div>
      <span class="vault-used" title={hosts().length ? names(hosts(), 30) : undefined}>{hosts().length ? plural(hosts().length, "host") : "Not used"}</span>
      <div class="vault-actions">
        <IconButton icon="copy" label="Copy public key" class="fine-only" disabled={!props.key.public_key} onClick={() => copy(props.key.public_key!, "public key")} />
        <IconButton ref={more} icon="more" label={`More for ${props.key.name}`} aria-expanded={menu.isOpen()} onClick={(event) => menu.open(event, items())} />
      </div>
      {menu.view()}
      <Show when={mode() === "delete"}><DeleteKey key={props.key} hosts={hosts()} onDelete={() => focusBeside(row, "[aria-expanded]")} onClose={() => setMode(undefined)} /></Show>
    </li>
  );
}

function DeleteKey(props: { key: VaultKey; hosts: Host[]; onDelete: () => () => void; onClose: () => void }): JSX.Element {
  const [busy, setBusy] = createSignal(false);
  const remove = async () => {
    setBusy(true);
    const { id, name } = props.key, moveOn = props.onDelete();
    try { await deleteVaultKey(id); moveOn(); toast(`Deleted ${name}`); } catch (error) { setBusy(false); toast(`Not deleted. ${errorText(error)}`, { kind: "error" }); }
  };
  return (
    <Dialog title={`Delete ${props.key.name}?`} onClose={props.onClose} footer={<>
      <Button autofocus onClick={props.onClose}>Cancel</Button>
      <Button variant="danger" icon="trash" busy={busy()} onClick={remove}>Delete key</Button>
    </>}>
      <Show when={props.hosts.length > 0}>
        <p class="callout" data-tone="warn"><Icon name="alert" /><span>{plural(props.hosts.length, "host signs", "hosts sign")} in with this key: <strong>{names(props.hosts)}</strong>. Without it the server asks for a password.</span></p>
      </Show>
      <p class="muted">The key disappears from the vault on all your devices. You can't undo this, so keep a copy of the private key if you still need it.</p>
    </Dialog>
  );
}

const devicesWith = (status: VaultEnrollment["status"]) => vault.vaultDevices().filter((device) => device.status === status);
const deviceIcon = (device: VaultEnrollment): IconName => (/android|pixel|phone|galaxy|ipad/i.test(device.device_name) ? "phone" : "device");

/** Other devices that ask for the vault. */
function Requests(): JSX.Element {
  const [reviewing, setReviewing] = createSignal<VaultEnrollment>();
  const pending = () => devicesWith("pending").filter((device) => device.id !== vault.thisDevice());
  const open = () => vault.vaultAccess() === "unlocked";
  return (
    <Show when={pending().length > 0}>
      <section class="section">
        <h2 class="section-title">{pending().length === 1 ? "A device asks" : "Devices ask"} for your keys</h2>
        <ul class="rows">
          <For each={pending()}>
            {(device) => (
              <li class="vault-request">
                <span class="vault-icon" data-tone="warn"><Icon name={deviceIcon(device)} size={16} /></span>
                <div class="lines"><strong title={device.device_name}>{device.device_name}</strong><span>Asked {ago(device.created_at, clock())}{open() ? "" : ". Approve it on a device that has the vault."}</span></div>
                <div class="row vault-buttons">
                  <Button variant="ghost" onClick={() => report(vault.revokeDevice(device.id).then(() => { toast(`Refused ${device.device_name}`); refocus(".vault-request .btn"); }))}>Refuse</Button>
                  <Show when={open()}><Button onClick={() => setReviewing(device)}>Review</Button></Show>
                </div>
              </li>
            )}
          </For>
        </ul>
      </section>
      <Show when={reviewing()} keyed>{(device) => <Approve device={device} onClose={() => setReviewing(undefined)} />}</Show>
    </Show>
  );
}

function Devices(): JSX.Element {
  const [revoking, setRevoking] = createSignal<VaultEnrollment>();
  return (
    <>
      <Show when={devicesWith("approved").length > 0}>
        <section class="section">
          <h2 class="section-title">Devices with access<span class="muted">{devicesWith("approved").length}</span></h2>
          <ul class="rows">
            <For each={devicesWith("approved")}>
              {(device) => (
                <li class="vault-device">
                  <span class="vault-icon"><Icon name={deviceIcon(device)} size={16} /></span>
                  <div class="lines">
                    <span class="vault-name"><strong title={device.device_name}>{device.device_name}</strong><Show when={device.id === vault.thisDevice()}><span class="badge" data-tone="accent">This browser</span></Show></span>
                    <span>Approved {day(device.approved_at ?? device.updated_at)}</span>
                  </div>
                  <Show when={device.id !== vault.thisDevice()}><Button variant="ghost" onClick={() => setRevoking(device)} aria-label={`Revoke ${device.device_name}`}>Revoke</Button></Show>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>
      <Show when={devicesWith("revoked").length > 0}>
        <details class="vault-history">
          <summary><Icon name="chevron-right" size={14} />{plural(devicesWith("revoked").length, "device")} without access any more</summary>
          <ul><For each={devicesWith("revoked")}>{(device) => <li><span class="truncate">{device.device_name}</span><span>{device.approved_at ? "Revoked" : "Refused"} {day(device.revoked_at ?? device.updated_at)}</span></li>}</For></ul>
        </details>
      </Show>
      <Show when={revoking()} keyed>{(device) => <Revoke device={device} onClose={() => setRevoking(undefined)} />}</Show>
    </>
  );
}

function Approve(props: { device: VaultEnrollment; onClose: () => void }): JSX.Element {
  const [sure, setSure] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const count = () => sync.services.vault.payload.keys.length;
  const approve = async () => {
    if (!sure()) return;
    setBusy(true);
    try {
      await approveDevice(props.device);
      toast(`${props.device.device_name} can open the vault now`, { kind: "ok" });
      props.onClose();
      refocus(".vault-request .btn:last-child");
    } catch (error) {
      setBusy(false);
      // A request that is not the one on the screen any more has to be reviewed again.
      const now = vault.vaultDevices().find((device) => device.id === props.device.id);
      if (now?.status !== "pending" || now.public_key_der_base64 !== props.device.public_key_der_base64) props.onClose();
      toast(`Not approved. ${errorText(error)}`, { kind: "error" });
    }
  };
  return (
    <Dialog title={`Give ${props.device.device_name} your keys?`} width={480} onClose={props.onClose} onSubmit={approve} footer={<>
      <Button autofocus onClick={props.onClose}>Cancel</Button>
      <Button type="submit" variant="primary" disabled={!sure()} busy={busy()}>Give access</Button>
    </>}>
      <p class="callout" data-tone="warn"><Icon name="alert" /><span>This device can then read {count() === 1 ? "your private key" : `your ${count()} private keys`} in the vault, and every key you add later.</span></p>
      <p class="muted">It asked {ago(props.device.created_at, clock())}. When the device shows a code, it must be this one:</p>
      <DeviceCode publicKey={props.device.public_key_der_base64} />
      <label class="vault-sure"><input type="checkbox" checked={sure()} onChange={(event) => setSure(event.currentTarget.checked)} /><span>This is my own device and I asked for this myself.</span></label>
    </Dialog>
  );
}

function Revoke(props: { device: VaultEnrollment; onClose: () => void }): JSX.Element {
  const [busy, setBusy] = createSignal(false);
  const revoke = async () => {
    setBusy(true);
    try {
      await vault.revokeDevice(props.device.id);
      toast(`${props.device.device_name} has no access any more`);
      props.onClose();
      refocus(".vault-device .btn");
    } catch (error) {
      setBusy(false);
      toast(`Not revoked. ${errorText(error)}`, { kind: "error" });
    }
  };
  return (
    <Dialog title={`Revoke ${props.device.device_name}?`} onClose={props.onClose}
      description="It can't get your keys from the Hub any more. Is the device lost or stolen? Then replace your keys on your servers too, because it may have kept a copy."
      footer={<>
        <Button autofocus onClick={props.onClose}>Cancel</Button>
        <Button variant="danger" busy={busy()} onClick={revoke}>Revoke access</Button>
      </>} />
  );
}
