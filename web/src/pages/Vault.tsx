import { createEffect, createMemo, createSignal, For, Show, type JSX } from "solid-js";
import type { Host, VaultKey, VaultPassword } from "../api/types";
import { defaultKeyId, setDefaultKey } from "../data/connect";
import { refresh, sync } from "../data/sync";
import { focusBeside } from "../lib/arrows";
import { byName, keyType, plural } from "../lib/text";
import { errorText } from "../lib/util";
import { report } from "../shell/actions";
import { openOverlay } from "../shell/overlays";
import { Button, createMenu, Dialog, EmptyState, Icon, IconButton, PageHeader, RenameInput, toast, type MenuItem } from "../ui";
import { findClosed, isClosed } from "../vault/closed";
import { vaultKeys } from "../vault/entries";
import { deleteVaultKey, hostsUsingKey, KEEP_SAFE, renameVaultKey, saveKeyFile, startNewVault } from "../vault/manage";
import { hostsUsingPassword, proofOf, vaultPasswords } from "../vault/passwords";
import { checkVault, passkeyCannotOpen, privateKey, unlockVault, unreadyPasskeys, vaultAccess, vaultProblem } from "../vault/vault";
import { goToSetting } from "./settings/jump";
import { names } from "./vault/parts";
import { Passwords } from "./vault/Passwords";
import "../styles/overlays.css";
import "../styles/vault.css";

const copy = (text: string, what: string) => report(navigator.clipboard.writeText(text).then(() => toast(`Copied the ${what}`, { kind: "ok" })));
const add = () => openOverlay({ kind: "vault-key" });
const addPassword = () => openOverlay({ kind: "vault-password" });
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
  const passwords = createMemo(() => vaultPasswords().toSorted(byName));
  const filled = () => keys().length > 0 || passwords().length > 0;

  const [restarting, setRestarting] = createSignal(false);

  checkVault().catch(() => {});
  // What the passkey does not open. It is only a hint, so a failure waits for the next visit.
  createEffect(() => { if (vaultAccess() === "unlocked" && sync.services.vault.revision) findClosed([...vaultKeys(), ...vaultPasswords().map(proofOf)]).catch(() => {}); });

  return (
    <div class="page">
      <div class="page-inner narrow">
        <PageHeader title="Vault"><Show when={sync.ready && filled()}><Button icon="plus" onClick={addPassword}>Add password</Button><Button variant="primary" icon="plus" onClick={add}>Add key</Button></Show></PageHeader>
        <Show when={sync.ready && vaultAccess() !== "loading"} fallback={
          <Show when={sync.error && !sync.ready} fallback={<div class="loading" aria-busy="true"><div class="section"><div class="section-title">Keys</div><div class="skeleton vault-rows-skeleton" /></div></div>}>
            <EmptyState icon="alert" title="Can't load your vault" actions={<Button icon="refresh" onClick={() => void refresh()}>Try again</Button>}>{sync.error}</EmptyState>
          </Show>
        }>
          <Locked onRestart={() => setRestarting(true)} />
          <Show when={!filled()}>
            <EmptyState icon="key" title="No keys yet" actions={<><Button icon="plus" onClick={addPassword}>Add password</Button><Button variant="primary" icon="plus" onClick={add}>Add key</Button></>}>
              Make an SSH key or add one, and your hosts can sign in with it from every browser. Passwords for hosts and for sudo fit in here too. Your passkey opens them. Portal only stores them, encrypted.
            </EmptyState>
          </Show>
          <Show when={keys().length > 0}>
            <section class="section">
              <h2 class="section-title">Keys<span class="muted">{keys().length}</span></h2>
              <ul class="rows"><For each={keys()}>{(key) => <KeyRow key={key} />}</For></ul>
              <Show when={keys().some(isClosed)}><p class="vault-note">Your passkey can't open the keys marked Locked yet: they were added before a passkey reset. Choose their key file once.</p></Show>
              <p class="vault-note">{vaultAccess() === "locked" ? "" : keys().some(isClosed) ? "It opens the other keys and every key you add here." : "Your passkey opens these keys."} Portal can't read them, and nobody can recover them without your passkey, so keep your key files too.</p>
            </section>
          </Show>
          <Show when={passwords().length > 0}><Passwords entries={passwords()} /></Show>
          <Show when={filled() && unreadyPasskeys() > 0}>
            <p class="callout vault-callout" data-tone="warn"><Icon name="passkey" /><span>{unreadyPasskeys() === 1 ? "Another passkey of yours" : `${unreadyPasskeys()} of your other passkeys`} can't open the vault yet, so don't count on {unreadyPasskeys() === 1 ? "it as a spare" : "them as spares"}. <button type="button" class="link" onClick={() => goToSetting("passkeys")}>Let {unreadyPasskeys() === 1 ? "it" : "them"} open the vault</button> in Settings.</span></p>
          </Show>
          <Show when={vaultAccess() === "unlocked" && filled()}>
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
  const saveCopy = () => {
    const { id, name } = props.key;
    openOverlay({
      kind: "ask", title: `Save a copy of ${name}?`, text: KEEP_SAFE, no: "Cancel", yes: "Save key file", icon: "download", safe: true,
      run: async () => { saveKeyFile(name, await privateKey(id)); toast("Before ssh uses the file, give it the mode 600."); },
    });
  };
  const items = (): MenuItem[] => [
    ...(isClosed(props.key) ? [{ label: "Choose key file", icon: "folder" as const, onSelect: reopen }] : []),
    { label: "Put on a host…", icon: "server", disabled: !props.key.public_key || isClosed(props.key), onSelect: () => openOverlay({ kind: "palette", scope: { ask: "put", key: props.key } }) },
    { label: "Save a copy of the key file", icon: "download", disabled: isClosed(props.key), onSelect: saveCopy },
    "separator",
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

function Restart(props: { keys: VaultKey[]; passwords: VaultPassword[]; onClose: () => void }): JSX.Element {
  const [busy, setBusy] = createSignal(false);
  const hosts = createMemo(() => [...props.keys.flatMap((key) => hostsUsingKey(key.id)), ...props.passwords.flatMap((entry) => hostsUsingPassword(entry.id))]);
  const what = () => [props.keys.length && plural(props.keys.length, "key"), props.passwords.length && plural(props.passwords.length, "password")].filter(Boolean).join(" and ");
  const all = () => [...props.keys, ...props.passwords].map((entry) => entry.name);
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
        <p class="callout" data-tone="warn"><Icon name="alert" /><span>This removes {what()} on all your devices: <strong>{all().slice(0, 6).join(", ")}{all().length > 6 ? ` and ${all().length - 6} more` : ""}</strong>. You can't undo this, so make sure that you have {[props.keys.length && "the key files", props.passwords.length && "the passwords"].filter(Boolean).join(" and ")} somewhere else.</span></p>
        <p class="muted">Your hosts, snippets and sessions stay.<Show when={hosts().length}> {plural(hosts().length, "host needs", "hosts need")} a key or a password again: {names(hosts())}.</Show></p>
      </Show>
      <Show when={passkeyCannotOpen()}><p class="callout" data-tone="warn"><Icon name="passkey" /><span>Your passkey can't open the new vault either. You also need a new passkey.</span></p></Show>
    </Dialog>
  );
}
