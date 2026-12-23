import { createEffect, createMemo, createSignal, For, Show, untrack, useContext, type JSX } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type { AuthMethod, Host } from "../api/types";
import { connect, defaultKeyId, splitAddress } from "../data/connect";
import { findHost, newGroup, newHost, saveGroup, saveHost, validateHost, type HostErrors, type HostField } from "../data/hosts";
import { plain, same } from "../data/patch";
import { sync } from "../data/sync";
import { sections } from "../lib/hostlist";
import { byName } from "../lib/text";
import { errorText, isMac } from "../lib/util";
import { Button, Dialog, Field, Icon, TagInput, toast } from "../ui";
import { Resting } from "../ui/resting";
import { removeHost } from "./remove";
import { vaultKey, vaultKeys } from "../vault/entries";
import { vaultPassword, vaultPasswords } from "../vault/passwords";
import { openOverlay } from "./overlays";
import { VaultKeyEditor, VaultPasswordEditor } from "./vaultDialogs";
import "../styles/overlays.css";

type SignIn = AuthMethod["type"];
const NEW_GROUP = "new", NEW_PASSWORD = "new", NEW_KEY = "new";

const keys = vaultKeys;
/** The key for hosts without one of their own. */
const defaultKey = () => vaultKey(defaultKeyId());
const firstAuth = (): AuthMethod => {
  const key = defaultKey() ?? keys()[0];
  return key ? { type: "public_key", vault_key_id: key.id } : { type: "agent" };
};

/**
 * Create or change a host. `focus: "username"` is for a host that cannot connect
 * because it has no username yet.
 */
export function HostEditor(props: { host?: Host; draft?: Partial<Host>; focus?: "username"; left?: string; then?: (host: Host) => void; onClose: () => void }): JSX.Element {
  const { then } = props;
  const saved = untrack(() => findHost(props.host?.id));
  const base = saved && plain(saved);
  const start: Host = untrack(() => ({ ...(base ?? newHost({ auth: firstAuth() })), ...plain(props.draft ?? (base ? {} : props.host) ?? {}) }));
  const [draft, setDraft] = createStore<Host>(plain(start));
  const [port, setPort] = createSignal(String(start.port));
  const [errors, setErrors] = createStore<HostErrors & { key?: string }>({});
  const [groupName, setGroupName] = createSignal<string>();
  /** What a pasted command said and this host does not keep. */
  const [left, setLeft] = createSignal(untrack(() => props.left));
  let form!: HTMLDivElement;
  let done = false;

  const signIn = () => draft.auth.type;
  /** In place of what is there. A store would add the fields to the old ones. */
  const setAuth = (next: AuthMethod) => setDraft("auth", reconcile(plain(next)));
  // Going back to the first choice gives the original setting back, field for field.
  const chooseSignIn = (next: SignIn) => {
    setErrors("key", undefined);
    setAuth(next === start.auth.type ? start.auth
      : next === "public_key" ? { type: next, vault_key_id: (defaultKey() ?? keys()[0])?.id ?? "" } : { type: next });
  };
  // An empty id means "vault key" is chosen while the vault has none.
  const chosenKey = () => (draft.auth.type === "public_key" ? draft.auth.vault_key_id : undefined);
  /** Without one the owner types it. */
  const chosenPassword = () => (draft.auth.type === "password" ? draft.auth.vault_password_id : undefined);
  const choosePassword = (id: string) => { if (draft.auth.type === "password") setAuth({ ...draft.auth, vault_password_id: id || undefined }); };
  const passwordHint = () => (!chosenPassword() ? "You type it in the terminal. Portal does not store it."
    : vaultPassword(chosenPassword()) ? "One tap types it when the terminal asks." : "It is no longer in the vault, so you type it in the terminal.");
  const chooseKey = (id: string) => { setErrors("key", undefined); if (draft.auth.type === "public_key") setAuth({ ...draft.auth, vault_key_id: id }); };
  /** The question for a new key or password, over this form. */
  const [adding, setAdding] = createSignal<"key" | "password">();
  // This form waits behind the lock, but a key or a password that is being typed does not.
  const resting = useContext(Resting);
  createEffect(() => { if (resting()) setAdding(undefined); });
  const signInHint = (): string => {
    switch (signIn()) {
      // These have a field of their own.
      case "public_key": case "password": return "";
      case "agent": return defaultKey() ? `The vault key ${defaultKey()!.name} signs in.` : "The server asks for a password in the terminal.";
    }
  };

  const groups = createMemo(() => sections([], sync.services.hosts.payload.groups, "name", () => undefined).map(({ id, group, parents }) => ({ id, name: [...parents, group!].map((item) => item.name).join(" / ") })));
  const knownTags = createMemo(() => [...new Set(sync.services.hosts.payload.hosts.flatMap((host) => host.tags))].sort());

  /** The draft as it would be saved. A host without a name is called after its address. */
  const result = (): Host => {
    const next = plain<Host>(draft);
    for (const field of ["name", "hostname", "username"] as const) next[field] = next[field].trim();
    next.name ||= next.hostname;
    next.port = Number(port());
    return next;
  };
  const check = (connecting = false): HostErrors & { key?: string } => {
    const found: HostErrors & { key?: string } = validateHost({ ...result(), port: port() });
    if (found.hostname) delete found.name; // the name follows the address
    if (connecting && !draft.username.trim() && !found.username) found.username = "Enter the username to sign in with.";
    if (signIn() === "public_key" && !keys().some((key) => key.id === chosenKey()) && !(base && same(base.auth, draft.auth))) found.key = "Choose a key.";
    return found;
  };
  const blur = (field: HostField) => { if (String(field === "port" ? port() : draft[field]).trim()) setErrors(field, check()[field]); };
  const set = (field: "name" | "hostname" | "username") => (event: InputEvent & { currentTarget: HTMLInputElement }) => {
    setDraft(field, event.currentTarget.value);
    setErrors(field, undefined);
  };
  /** Take a pasted "ssh john@web -p 2222" apart. */
  const spread = (text: string): boolean => {
    const parts = splitAddress(text);
    if (!parts) return false;
    setLeft(parts.left);
    setDraft("hostname", parts.hostname);
    if (parts.username) setDraft("username", parts.username);
    if (parts.port) setPort(String(parts.port));
    setErrors({ hostname: undefined, username: undefined, port: undefined });
    return true;
  };

  const save = (andConnect = false) => {
    const found = check(andConnect);
    setErrors({ name: undefined, hostname: undefined, port: undefined, username: undefined, key: undefined, ...found });
    if (Object.keys(found).length) return form.querySelector<HTMLElement>("[data-invalid] :is(.input, .select)")?.focus();
    const next = result();
    const name = groupName()?.trim();
    const work: Promise<void>[] = [];
    if (name) {
      const known = sync.services.hosts.payload.groups.find((group) => group.name === name);
      const group = known ?? newGroup(name);
      if (!known) work.push(saveGroup(group));
      next.group_id = group.id;
    }
    work.push(saveHost(next, base));
    done = true;
    props.onClose();
    // The change is on screen already. When the server refuses it, offer the text back.
    Promise.all(work).catch((error) => toast(errorText(error), { kind: "error", action: { label: "Edit again", run: () => openOverlay({ kind: "host", host: base, draft: next }), leads: true } }));
    if (then) then(next);
    else if (andConnect) connect(next);
  };
  const close = () => {
    if (done) return;
    const next = result();
    const changed = !same(next, { ...start, name: start.name || next.hostname });
    done = true;
    props.onClose();
    if (changed) toast("Your changes are not saved.", { action: { label: "Continue editing", run: () => openOverlay({ kind: "host", host: base, draft: next, then }), leads: true } });
  };

  const connectFirst = props.focus === "username";
  /** With the address filled in, the username is what comes next. */
  const atUsername = connectFirst || (!base && Boolean(start.hostname) && !start.username);
  // The main button is the last one.
  const buttons = () => {
    if (then) return <Button type="submit" variant="primary">Save and go on</Button>;
    const connects = <Button type={connectFirst ? "submit" : "button"} variant={connectFirst ? "primary" : undefined} onClick={() => { if (!connectFirst) save(true); }}>Save and connect</Button>;
    const saves = <Button type={connectFirst ? "button" : "submit"} variant={connectFirst ? undefined : "primary"} onClick={() => { if (connectFirst) save(); }}>Save host</Button>;
    return base && !connectFirst ? saves : connectFirst ? [saves, connects] : [connects, saves];
  };

  return (<>
    <Dialog title={base ? `Edit ${base.name}` : "New host"} width={540} onClose={close} onSubmit={() => save(connectFirst || then !== undefined)} footer={<>
      <Show when={base}><Button variant="ghost" class="start delete" icon="trash" onClick={() => { done = true; props.onClose(); removeHost(base!); }}>Delete</Button></Show>
      <Button onClick={close}>Cancel</Button>
      {buttons()}
    </>}>
      <div class="fields" ref={form} onKeyDown={(event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); save(connectFirst || then !== undefined); } }}>
        <div class="two-thirds">
          <Field label="Address" error={errors.hostname} hint={left() && <>Left out: <span class="mono">{left()}</span></>}>
            {(id) => <input id={id} class="input code" type="text" inputmode="url" autofocus={!atUsername} autocomplete="off" autocapitalize="off" spellcheck={false} placeholder="server.example.com" value={draft.hostname}
              onInput={set("hostname")} onBlur={() => { if (!spread(draft.hostname)) blur("hostname"); }}
              onPaste={(event) => { if (spread(event.clipboardData?.getData("text") ?? "")) event.preventDefault(); }} />}
          </Field>
        </div>
        <div class="third">
          <Field label="Port" error={errors.port}>
            {(id) => <input id={id} class="input code" type="text" inputmode="numeric" autocomplete="off" maxlength={5} value={port()} onInput={(event) => { setPort(event.currentTarget.value); setErrors("port", undefined); }} onBlur={() => blur("port")} />}
          </Field>
        </div>
        <div class="half">
          <Field label="Username" error={errors.username} hint={connectFirst ? "Portal needs a username to sign in." : undefined}>
            {(id) => <input id={id} class="input code" type="text" autofocus={atUsername} autocomplete="off" autocapitalize="off" spellcheck={false} value={draft.username} onInput={set("username")} onBlur={() => blur("username")} />}
          </Field>
        </div>
        <div class="half">
          <Field label="Name" optional error={errors.name}>
            {(id) => <input id={id} class="input" type="text" autocomplete="off" spellcheck={false} placeholder={draft.hostname.trim()} value={draft.name} onInput={set("name")} />}
          </Field>
        </div>
        <div class="half">
          <Field label="Sign in with">
            {(id) => (
              <select id={id} class="select" value={signIn()} onChange={(event) => chooseSignIn(event.currentTarget.value as SignIn)}>
                <option value="public_key">Vault key</option>
                <option value="agent">Default key</option>
                <option value="password">Password</option>
              </select>
            )}
          </Field>
        </div>
        <div class="half">
          <Show when={signIn() === "password"}>
            <Field label="Password" hint={passwordHint()}>
              {(id) => (
                <select id={id} class="select" value={chosenPassword() ?? ""} onChange={({ currentTarget: select }) => {
                  if (select.value !== NEW_PASSWORD) return choosePassword(select.value);
                  select.value = chosenPassword() ?? "";
                  setAdding("password");
                }}>
                  <option value="">I type it myself</option>
                  <Show when={chosenPassword() && !vaultPassword(chosenPassword())}><option value={chosenPassword()}>A password that was deleted</option></Show>
                  <For each={vaultPasswords().toSorted(byName)}>{(entry) => <option value={entry.id}>{entry.name}</option>}</For>
                  <option value={NEW_PASSWORD}>Add a password…</option>
                </select>
              )}
            </Field>
          </Show>
          <Show when={signInHint()}><p class="field-hint sign-in-hint">{signInHint()}</p></Show>
          <Show when={signIn() === "public_key"}>
            <Show when={keys().length} fallback={
              <p class="field-hint sign-in-hint">Your vault has no keys yet. <button type="button" class="link" onClick={() => setAdding("key")}>Add a key</button></p>
            }>
              <Field label="Key" error={errors.key}>
                {(id) => (
                  <select id={id} class="select" value={chosenKey() ?? ""} onChange={({ currentTarget: select }) => {
                    if (select.value !== NEW_KEY) return chooseKey(select.value);
                    select.value = chosenKey() ?? "";
                    setAdding("key");
                  }}>
                    <Show when={!keys().some((key) => key.id === chosenKey())}><option value={chosenKey() ?? ""}>{chosenKey() ? "A key that was deleted" : "Choose a key"}</option></Show>
                    <For each={keys()}>{(key) => <option value={key.id}>{key.name}</option>}</For>
                    <option value={NEW_KEY}>Add a key…</option>
                  </select>
                )}
              </Field>
            </Show>
          </Show>
        </div>
        <div class="half">
          <Field label="Group">
            {(id) => (
              <Show when={groupName() !== undefined} fallback={
                <select id={id} class="select" value={draft.group_id ?? ""} onChange={(event) => { if (event.currentTarget.value === NEW_GROUP) setGroupName(""); else setDraft("group_id", event.currentTarget.value || undefined); }}>
                  <option value="">No group</option>
                  <For each={groups()}>{(group) => <option value={group.id}>{group.name}</option>}</For>
                  <option value={NEW_GROUP}>New group…</option>
                </select>
              }>
                <div class="new-group">
                  <input id={id} class="input" type="text" autocomplete="off" placeholder="Name of the new group" value={groupName()} ref={(node) => queueMicrotask(() => node.focus())}
                    onInput={(event) => setGroupName(event.currentTarget.value)} />
                  <button type="button" class="icon-btn small" aria-label="Choose an existing group" title="Choose an existing group" onClick={() => setGroupName(undefined)}><Icon name="x" /></button>
                </div>
              </Show>
            )}
          </Field>
        </div>
        <div class="half">
          <Field label="Tags" optional>{(id) => <TagInput id={id} tags={draft.tags} suggestions={knownTags()} onChange={(tags) => setDraft("tags", tags)} />}</Field>
        </div>
        <Field label="Notes" optional>
          {(id) => <textarea id={id} class="input notes" rows={2} aria-keyshortcuts={isMac ? "Meta+Enter" : "Control+Enter"} value={draft.notes ?? ""} onInput={(event) => setDraft("notes", event.currentTarget.value)} />}
        </Field>
      </div>
    </Dialog>
    <Show when={adding() === "password"}><VaultPasswordEditor done={choosePassword} onClose={() => setAdding(undefined)} /></Show>
    <Show when={adding() === "key"}><VaultKeyEditor done={chooseKey} onClose={() => setAdding(undefined)} /></Show>
  </>);
}
