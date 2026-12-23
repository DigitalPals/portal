import { createEffect, createMemo, createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import type { Host, VaultPassword } from "../../api/types";
import { focusBeside } from "../../lib/arrows";
import { day, plural } from "../../lib/text";
import { errorText } from "../../lib/util";
import { report } from "../../shell/actions";
import { openOverlay } from "../../shell/overlays";
import { Button, createMenu, Dialog, Icon, IconButton, RenameInput, toast, type MenuItem } from "../../ui";
import { isClosed } from "../../vault/closed";
import { changePassword, deletePassword, hostsUsingPassword, proofOf, readPassword } from "../../vault/passwords";
import { vaultAccess } from "../../vault/vault";
import { names } from "./parts";

/** How long a password stays on the screen. */
const MOMENT = 15_000;

async function textOf({ id, name }: VaultPassword): Promise<string> {
  const bytes = await readPassword({ id, name });
  try { return new TextDecoder().decode(bytes); } finally { bytes.fill(0); }
}

/** Safari only lets a page copy during the click itself, so the clipboard gets a promise. */
async function copy(entry: VaultPassword): Promise<void> {
  const text = textOf(entry);
  try {
    if (typeof ClipboardItem === "undefined") await navigator.clipboard.writeText(await text);
    else await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((value) => new Blob([value], { type: "text/plain" })) })]);
  } catch {
    // Why it did not open says more.
    await text;
    throw new Error(`Your browser did not allow copying. Choose Show for a moment and copy ${entry.name} yourself.`);
  }
  toast(`Copied ${entry.name}. It stays on your clipboard until you copy something else.`, { kind: "ok" });
}

export function Passwords(props: { entries: VaultPassword[] }): JSX.Element {
  const locked = () => props.entries.some((entry) => isClosed(proofOf(entry)));
  return (
    <section class="section">
      <h2 class="section-title">Passwords<span class="muted">{props.entries.length}</span></h2>
      <ul class="rows"><For each={props.entries}>{(entry) => <PasswordRow entry={entry} />}</For></ul>
      <Show when={locked()}><p class="vault-note">Your passkey can't open the passwords marked Locked: they were added before a passkey reset. Type them in again, or delete them.</p></Show>
      <p class="vault-note">When a terminal asks for a password, a button offers these. Portal never types one by itself. It can't read them, and nobody can recover them without your passkey, so know them, or keep them somewhere else too.</p>
    </section>
  );
}

function PasswordRow(props: { entry: VaultPassword }): JSX.Element {
  const menu = createMenu();
  const [mode, setMode] = createSignal<"rename" | "delete">();
  const [newName, setNewName] = createSignal<string>();
  const [shown, setShown] = createSignal<string>();
  const locked = () => isClosed(proofOf(props.entry));
  const hosts = createMemo(() => hostsUsingPassword(props.entry.id));
  let row!: HTMLLIElement;
  let more!: HTMLButtonElement;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const hide = () => { clearTimeout(timer); setShown(undefined); };
  const show = async () => {
    const text = await textOf(props.entry);
    if (document.visibilityState === "hidden") return;
    clearTimeout(timer);
    setShown(text);
    timer = setTimeout(hide, MOMENT);
  };
  // Nothing stays readable behind another window, in the list of open apps, or after the vault closed.
  const onHidden = () => { if (document.visibilityState === "hidden") hide(); };
  document.addEventListener("visibilitychange", onHidden);
  createEffect(() => { if (vaultAccess() !== "unlocked") hide(); });
  onCleanup(() => { hide(); document.removeEventListener("visibilitychange", onHidden); });

  const rename = async (name: string, byKey: boolean) => {
    setMode(undefined);
    if (byKey) more.focus({ preventScroll: true });
    if (!name || name === props.entry.name) return;
    setNewName(name);
    try { await changePassword(props.entry.id, { name }); } catch (error) { toast(`Not renamed. ${errorText(error)}`, { kind: "error" }); }
    setNewName(undefined);
  };
  const change = () => openOverlay({ kind: "vault-password", id: props.entry.id });
  const items = (): MenuItem[] => [
    ...(locked() ? [{ label: "Type it in again", icon: "pencil" as const, onSelect: change }] : [
      shown() === undefined ? { label: "Show for a moment", icon: "eye" as const, onSelect: () => report(show()) } : { label: "Hide", icon: "eye-off" as const, onSelect: hide },
      { label: "Copy", icon: "copy" as const, onSelect: () => report(copy(props.entry)) },
      { label: "Change", icon: "password" as const, onSelect: change },
      { label: "Rename", icon: "pencil" as const, onSelect: () => setMode("rename") },
    ]),
    "separator",
    { label: "Delete", icon: "trash", danger: true, onSelect: () => setMode("delete") },
  ];
  return (
    <li class="vault-key" data-closed={locked() ? "" : undefined} ref={row} onContextMenu={(event) => { if (!mode() && shown() === undefined) menu.open(event, items()); }}>
      <span class="vault-icon"><Icon name="password" size={16} /></span>
      <div class="lines">
        <Show when={mode() === "rename"} fallback={
          <span class="vault-name"><strong title={props.entry.name}>{newName() ?? props.entry.name}</strong><Show when={locked()}><span class="badge" data-tone="warn" title="Your passkey can't open this password. Type it in again.">Locked</span></Show></span>
        }>
          <RenameInput label="Password name" value={props.entry.name} maxLength={120} onSave={rename} onCancel={() => { setMode(undefined); more.focus({ preventScroll: true }); }} />
        </Show>
        <Show when={shown() !== undefined} fallback={<span>{props.entry.updated_at === props.entry.created_at ? "Added" : "Changed"} {day(props.entry.updated_at)}</span>}>
          <span class="vault-secret mono">{shown()}</span>
        </Show>
      </div>
      {/* Without a host it can still be for sudo. */}
      <Show when={hosts().length > 0 && shown() === undefined}><span class="vault-used" title={names(hosts(), 30)}>{plural(hosts().length, "host")}</span></Show>
      <Show when={locked()}><Button class="vault-open" onClick={change}>Type it in again</Button></Show>
      <div class="vault-actions">
        <Show when={shown() !== undefined}><IconButton icon="eye-off" label="Hide the password" onClick={() => { hide(); more.focus({ preventScroll: true }); }} /></Show>
        <Show when={!locked()}><IconButton icon="copy" label="Copy password" class="fine-only" onClick={() => report(copy(props.entry))} /></Show>
        <IconButton ref={more} icon="more" label={`More for ${props.entry.name}`} aria-expanded={menu.isOpen()} onClick={(event) => menu.open(event, items())} />
      </div>
      {menu.view()}
      <Show when={mode() === "delete"}><Delete entry={props.entry} hosts={hosts()} onDelete={() => focusBeside(row, "[aria-expanded]")} onClose={() => setMode(undefined)} /></Show>
    </li>
  );
}

function Delete(props: { entry: VaultPassword; hosts: Host[]; onDelete: () => () => void; onClose: () => void }): JSX.Element {
  const [busy, setBusy] = createSignal(false);
  const remove = async () => {
    setBusy(true);
    const { id, name } = props.entry, moveOn = props.onDelete();
    try { await deletePassword(id); moveOn(); toast(`Deleted ${name}`); } catch (error) { setBusy(false); toast(`Not deleted. ${errorText(error)}`, { kind: "error" }); }
  };
  return (
    <Dialog title={`Delete ${props.entry.name}?`} onClose={props.onClose} footer={<>
      <Button autofocus onClick={props.onClose}>Cancel</Button>
      <Button variant="danger" icon="trash" busy={busy()} onClick={remove}>Delete password</Button>
    </>}>
      <Show when={props.hosts.length > 0}>
        <p class="callout" data-tone="warn"><Icon name="alert" /><span>{plural(props.hosts.length, "host uses", "hosts use")} this password: <strong>{names(props.hosts)}</strong>. After this you type it yourself.</span></p>
      </Show>
      <p class="muted">The password disappears from the vault on all your devices. On your hosts it stays the same. You can't undo this.</p>
    </Dialog>
  );
}
