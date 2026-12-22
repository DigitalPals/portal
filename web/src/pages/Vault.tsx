import { createEffect, createMemo, createSignal, For, onCleanup, Show, type JSX } from "solid-js";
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
import { Button, createMenu, Dialog, EmptyState, Icon, IconButton, PageHeader, RenameInput, toast, type IconName, type MenuItem } from "../ui";
import { findClosedKeys, isClosed, isForeign } from "../vault/closed";
import { refreshVaultDevices, revokeDevice, vaultDevices } from "../vault/devices";
import { vaultKeys } from "../vault/entries";
import { approveDevice, deleteVaultKey, hostsUsingKey, renameVaultKey, startNewVault } from "../vault/manage";
import { checkVault, passkeyCannotOpen, unlockVault, unreadyPasskeys, vaultAccess, vaultProblem } from "../vault/vault";
import "../styles/overlays.css";
import "../styles/vault.css";

const names = (hosts: Host[], most = 6) => hosts.slice(0, most).map((host) => host.name).join(", ") + (hosts.length > most ? ` and ${hosts.length - most} more` : "");
const copy = (text: string, what: string) => report(navigator.clipboard.writeText(text).then(() => toast(`Copied the ${what}`, { kind: "ok" })));
const add = () => openOverlay({ kind: "vault-key" });
/** What had the focus can go away with its row. The first of these that is there takes over. */
const refocus = (...selectors: string[]) => setTimeout(() => {
  if (document.activeElement !== document.body) return;
  for (const selector of [...selectors, ".page h1"]) {
    const next = document.querySelector<HTMLElement>(selector);
    if (next) return next.focus({ preventScroll: true });
  }
});

export default function Vault(): JSX.Element {
  const keys = createMemo(() => vaultKeys().toSorted(byName));
  const passwords = () => sync.services.vault.payload.secrets?.length ?? 0;

  const [restarting, setRestarting] = createSignal(false);

  // Requests come from other devices, and nothing pushes the list.
  const [listError, setListError] = createSignal<string>();
  const list = () => refreshVaultDevices().then(() => setListError(undefined), (error) => setListError(errorText(error)));
  void list();
  const timer = setInterval(() => { if (document.visibilityState === "visible") void list(); }, 10_000);
  onCleanup(() => clearInterval(timer));
  checkVault().catch(() => {});
  // Which keys the passkey does not open. It is only a hint, so a failure waits for the next visit.
  createEffect(() => { if (vaultAccess() === "unlocked" && sync.services.vault.revision) findClosedKeys().catch(() => {}); });

  return (
    <div class="page">
      <div class="page-inner narrow">
        <PageHeader title="Vault"><Show when={sync.ready && keys().length > 0}><Button variant="primary" icon="plus" onClick={add}>Add key</Button></Show></PageHeader>
        <Show when={sync.ready && vaultAccess() !== "loading"} fallback={
          <Show when={sync.error && !sync.ready} fallback={<div class="loading" aria-busy="true"><div class="section"><div class="section-title">Keys</div><div class="skeleton vault-rows-skeleton" /></div></div>}>
            <EmptyState icon="alert" title="Can't load your vault" actions={<Button icon="refresh" onClick={() => void refresh()}>Try again</Button>}>{sync.error}</EmptyState>
          </Show>
        }>
          <Locked onRestart={() => setRestarting(true)} />
          <Requests />
          <Show when={keys().length > 0} fallback={
            <EmptyState icon="key" title="No keys yet" actions={<Button variant="primary" icon="plus" onClick={add}>Add key</Button>}>
              Add an SSH key, and your hosts can sign in with it from every browser. Your passkey opens it. The Hub only stores it, encrypted.
            </EmptyState>
          }>
            <section class="section">
              <h2 class="section-title">Keys<span class="muted">{keys().length}</span></h2>
              <ul class="rows"><For each={keys()}>{(key) => <KeyRow key={key} />}</For></ul>
              <Show when={keys().some(isClosed)}><p class="vault-note">Your passkey can't open the keys marked Locked yet: they were added in Portal desktop or before a passkey reset. Choose their key file once.</p></Show>
              <p class="vault-note">{vaultAccess() === "locked" ? "" : keys().some(isClosed) ? "It opens the other keys and every key you add here." : "Your passkey opens these keys."} The Hub can't read them, and nobody can recover them without your passkey, so keep your key files too.</p>
              <Show when={unreadyPasskeys() > 0}>
                <p class="callout vault-callout" data-tone="warn"><Icon name="passkey" /><span>{unreadyPasskeys() === 1 ? "Another passkey of yours" : `${unreadyPasskeys()} of your other passkeys`} can't open the vault yet, so don't count on it as a spare. Sign in with it once, and choose Unlock here with the passkey you use now.</span></p>
              </Show>
            </section>
          </Show>
          <Show when={passwords()}><p class="vault-note">The vault also holds {plural(passwords(), "remote desktop password")} for the desktop app.</p></Show>
          <Show when={listError() && !vaultDevices().length}><p class="vault-note" role="status">The list of devices is not available. {listError()}</p></Show>
          <Devices />
          <Show when={vaultAccess() === "unlocked" && keys().length + passwords() > 0}>
            <p class="vault-note vault-restart"><button type="button" class="link" onClick={() => setRestarting(true)}>Remove this vault and start a new one</button></p>
          </Show>
          <Show when={restarting()}><Restart keys={keys()} passwords={passwords()} onClose={() => setRestarting(false)} /></Show>
        </Show>
      </div>
    </div>
  );
}

/** Signing in opens the vault, so this only shows when that did not work. */
function Locked(props: { onRestart: () => void }): JSX.Element {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const unlock = async () => {
    setBusy(true);
    setError(undefined);
    try { await unlockVault(); } catch (cause) { setError(errorText(cause)); }
    setBusy(false);
  };
  return (
    <Show when={vaultAccess() === "locked"}>
      <section class="vault-status" aria-live="polite">
        <span class="vault-icon"><Icon name="lock" size={18} /></span>
        <div class="vault-text">
          <h2>Your vault is locked</h2>
          <p>{error() ?? vaultProblem() ?? "Your passkey opens it. Portal also asks when you connect to a host that needs a key."}</p>
        </div>
        <div class="vault-side">
          <Button variant="ghost" onClick={props.onRestart}>Start a new vault</Button>
          <Button variant="primary" icon="passkey" busy={busy()} onClick={unlock}>Unlock</Button>
        </div>
      </section>
    </Show>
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
  const reopen = () => openOverlay({ kind: "vault-key", reopen: props.key });
  const items = (): MenuItem[] => [
    ...(isClosed(props.key) ? [{ label: "Choose key file", icon: "folder" as const, onSelect: reopen }] : []),
    { label: "Copy public key", icon: "copy", disabled: !props.key.public_key, onSelect: () => copy(props.key.public_key!, "public key") },
    { label: "Copy fingerprint", icon: "passkey", disabled: !props.key.fingerprint, onSelect: () => copy(props.key.fingerprint!, "fingerprint") },
    { label: "Use as default here", icon: "key", disabled: isDefault(), onSelect: () => { setDefaultKey(props.key.id); toast(`${props.key.name} is the default key in this browser`, { kind: "ok" }); } },
    { label: "Rename", icon: "pencil", onSelect: () => setMode("rename") },
    "separator",
    { label: "Delete", icon: "trash", danger: true, onSelect: () => setMode("delete") },
  ];
  return (
    <li class="vault-key" data-closed={isClosed(props.key) ? "" : undefined} ref={row} onContextMenu={(event) => { if (!mode()) menu.open(event, items()); }}>
      <span class="vault-icon"><Icon name="key" size={16} /></span>
      <div class="lines">
        <Show when={mode() === "rename"} fallback={
          <span class="vault-name"><strong title={props.key.name}>{newName() ?? props.key.name}</strong><Show when={isDefault()}><span class="badge" title="Signs in to hosts that name no key of their own, from this browser.">Default</span></Show><Show when={isClosed(props.key)}><span class="badge" data-tone="warn" title="Your passkey can't open this key yet. Choose its key file once.">Locked</span></Show></span>
        }>
          <RenameInput label="Key name" value={props.key.name} maxLength={120} onSave={rename} onCancel={() => { setMode(undefined); more.focus({ preventScroll: true }); }} />
        </Show>
        <span class="vault-print">{keyType(props.key.algorithm)}<Show when={props.key.fingerprint}>{(print) => <button type="button" class="mono" title={`${print()}\nClick to copy`} aria-label={`Copy fingerprint ${print()}`} onClick={() => copy(print(), "fingerprint")}>{print()}</button>}</Show></span>
      </div>
      <span class="vault-used" title={hosts().length ? names(hosts(), 30) : undefined}>{hosts().length ? plural(hosts().length, "host") : "Not used"}</span>
      <Show when={isClosed(props.key)}><Button class="vault-open" onClick={reopen}>Choose key file</Button></Show>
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

function Restart(props: { keys: VaultKey[]; passwords: number; onClose: () => void }): JSX.Element {
  const [busy, setBusy] = createSignal(false);
  const hosts = createMemo(() => props.keys.flatMap((key) => hostsUsingKey(key.id)));
  const approved = () => devicesWith("approved").length;
  const what = () => [
    ...(props.keys.length ? [plural(props.keys.length, "key")] : []), ...(props.passwords ? [plural(props.passwords, "remote desktop password")] : []),
  ].join(" and ");
  const restart = async () => {
    setBusy(true);
    try {
      await startNewVault();
      props.onClose();
      toast(vaultAccess() === "unlocked" ? "Your new vault is ready" : "The old vault is gone", { kind: "ok" });
      refocus(".vault-side .btn:last-child");
    } catch (error) {
      setBusy(false);
      toast(`No new vault yet. ${errorText(error)}`, { kind: "error" });
    }
  };
  return (
    <Dialog title="Start a new vault?" width={500} onClose={props.onClose} footer={<>
      <Button autofocus onClick={props.onClose}>Cancel</Button>
      <Button variant="danger" icon="trash" busy={busy()} onClick={restart}>{what() ? "Remove and start new" : "Start new"}</Button>
    </>}>
      <Show when={what()} fallback={<p class="muted">Your vault is empty. A new one gets a new secret, which your passkey opens.</p>}>
        <p class="callout" data-tone="warn"><Icon name="alert" /><span>This removes {what()} from all your devices, Portal desktop too<Show when={props.keys.length}>: <strong>{props.keys.slice(0, 6).map((key) => key.name).join(", ")}{props.keys.length > 6 ? ` and ${props.keys.length - 6} more` : ""}</strong></Show>. You can't undo this, so make sure that you have the key files.</span></p>
        <p class="muted">Your hosts, snippets and sessions stay.<Show when={hosts().length}> {plural(hosts().length, "host needs", "hosts need")} a key again: {names(hosts())}.</Show><Show when={approved()}> {plural(approved(), "device loses", "devices lose")} access.</Show></p>
      </Show>
      <Show when={passkeyCannotOpen()}><p class="callout" data-tone="warn"><Icon name="passkey" /><span>Your passkey can't open the new vault either. You also need a new passkey.</span></p></Show>
    </Dialog>
  );
}

const devicesWith = (status: VaultEnrollment["status"]) => vaultDevices().filter((device) => device.status === status);
const deviceIcon = (device: VaultEnrollment): IconName => (/android|pixel|phone|galaxy|ipad/i.test(device.device_name) ? "phone" : "device");

/** Devices without a passkey of their own, such as Portal Android, that ask for the keys. */
function Requests(): JSX.Element {
  const [reviewing, setReviewing] = createSignal<VaultEnrollment>();
  const pending = () => devicesWith("pending");
  return (
    <Show when={pending().length > 0}>
      <section class="section">
        <h2 class="section-title">{pending().length === 1 ? "A device asks" : "Devices ask"} for your keys</h2>
        <ul class="rows">
          <For each={pending()}>
            {(device) => (
              <li class="vault-request">
                <span class="vault-icon" data-tone="warn"><Icon name={deviceIcon(device)} size={16} /></span>
                <div class="lines"><strong title={device.device_name}>{device.device_name}</strong><span>Asked {ago(device.created_at, clock())}</span></div>
                <div class="row vault-buttons">
                  <Button variant="ghost" onClick={() => report(revokeDevice(device.id).then(() => { toast(`Refused ${device.device_name}`); refocus(".vault-request .btn"); }))}>Refuse</Button>
                  <Button onClick={() => setReviewing(device)}>Review</Button>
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
                    <span class="vault-name"><strong title={device.device_name}>{device.device_name}</strong></span>
                    <span>Approved {day(device.approved_at ?? device.updated_at)}</span>
                  </div>
                  <Button variant="ghost" onClick={() => setRevoking(device)} aria-label={`Revoke ${device.device_name}`}>Revoke</Button>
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
  const count = () => vaultKeys().length;
  /** The new device opens what this browser wrote, not what the desktop wrote. */
  const foreign = () => vaultKeys().some(isForeign);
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
      const now = vaultDevices().find((device) => device.id === props.device.id);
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
      <Show when={foreign()}><p class="muted">Keys that were added in Portal desktop don't open on it. To use those, approve the device in Portal desktop instead.</p></Show>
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
      await revokeDevice(props.device.id);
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
