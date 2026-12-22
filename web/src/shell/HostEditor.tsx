import { createMemo, createSignal, For, Show, untrack, type JSX } from "solid-js";
import { createStore } from "solid-js/store";
import type { AuthMethod, Host } from "../api/types";
import { connect, splitAddress } from "../data/connect";
import { findHost, newGroup, newHost, saveGroup, saveHost, validateHost, type HostErrors, type HostField } from "../data/hosts";
import { plain, same } from "../data/patch";
import { sync } from "../data/sync";
import { sections } from "../lib/hostlist";
import { go } from "../lib/router";
import { plural } from "../lib/text";
import { errorText, isMac } from "../lib/util";
import { Button, Dialog, Field, Icon, TagInput, toast } from "../ui";
import { removeHost } from "./remove";
import { vaultKey, vaultKeys } from "../vault/entries";
import { openOverlay } from "./overlays";
import "../styles/overlays.css";

/** "vault" and "file" are both the desktop's public_key. "file" and "prompts" only show for a host that has them. */
type SignIn = "vault" | "agent" | "password" | "file" | "prompts";
const signInOf = (auth: AuthMethod): SignIn =>
  auth.type === "public_key" ? (auth.vault_key_id ? "vault" : "file") : auth.type === "keyboard_interactive" ? "prompts" : auth.type;
const NEW_GROUP = "new";

const keys = vaultKeys;
/** The key for hosts without one of their own; the same choice as `keyFor` in data/connect.ts. */
const defaultKey = () => vaultKey(sync.services.settings.payload.portal_hub?.default_vault_key_id ?? undefined) ?? (keys().length === 1 ? keys()[0] : undefined);
const firstAuth = (): AuthMethod => {
  const key = defaultKey() ?? keys()[0];
  return key ? { type: "public_key", key_path: null, vault_key_id: key.id } : { type: "agent" };
};

type Vnc = Host & { vnc_port?: number };

/**
 * Create or change a host. Fields this browser cannot use (port forwards, jump
 * host, VNC settings) stay in the draft untouched. `focus: "username"` is for a
 * host that cannot connect because it has no username yet.
 */
export function HostEditor(props: { host?: Host; draft?: Partial<Host>; focus?: "username"; left?: string; onClose: () => void }): JSX.Element {
  const saved = untrack(() => findHost(props.host?.id));
  const base = saved && plain(saved);
  const start: Vnc = untrack(() => ({ ...(base ?? newHost({ auth: firstAuth() })), ...plain(props.draft ?? (base ? {} : props.host) ?? {}) }));
  const vnc = start.protocol === "vnc";
  const [draft, setDraft] = createStore<Vnc>(plain(start));
  const [port, setPort] = createSignal(String(vnc ? start.vnc_port ?? 5900 : start.port));
  const [errors, setErrors] = createStore<HostErrors & { key?: string }>({});
  const [groupName, setGroupName] = createSignal<string>();
  /** What a pasted command said and this host does not keep. */
  const [left, setLeft] = createSignal(untrack(() => props.left));
  let form!: HTMLDivElement;
  let done = false;

  // Going back to the first choice gives the original setting back, field for field.
  const signIn = () => signInOf(draft.auth);
  const chooseSignIn = (next: SignIn) => {
    setErrors("key", undefined);
    setDraft("auth", () => plain<AuthMethod>(next === signInOf(start.auth) ? start.auth
      : next === "vault" ? { type: "public_key", key_path: null, vault_key_id: (defaultKey() ?? keys()[0])?.id ?? "" }
      : next === "file" ? { type: "public_key", key_path: null } : { type: next === "prompts" ? "keyboard_interactive" : next }));
  };
  // An empty id means "vault key" is chosen while the vault has none.
  const chosenKey = () => { const id = draft.auth.type === "public_key" ? draft.auth.vault_key_id : undefined; return vaultKey(id ?? undefined)?.id ?? id; };
  const signInHint = (): string => {
    const here = defaultKey() ? `Here the vault key ${defaultKey()!.name} signs in.` : "Here the server asks for a password in the terminal.";
    switch (signIn()) {
      case "vault": return "";
      case "password": return "You type it in the terminal. Portal does not store it.";
      case "prompts": return "The server asks its questions in the terminal, for example for a code.";
      case "agent": return `Portal desktop uses your SSH agent. ${here}`;
      case "file": return `Portal desktop uses ${(draft.auth as { key_path?: string | null }).key_path ?? "the key files on your computer"}. ${here}`;
    }
  };

  const groups = createMemo(() => sections([], sync.services.hosts.payload.groups, "name", () => undefined).map(({ id, group, parents }) => ({ id, name: [...parents, group!].map((item) => item.name).join(" / ") })));
  const knownTags = createMemo(() => [...new Set(sync.services.hosts.payload.hosts.flatMap((host) => host.tags))].sort());

  /** The draft as it would be saved. A host without a name is called after its address. */
  const result = (): Vnc => {
    const next = plain<Vnc>(draft);
    for (const field of ["name", "hostname", "username"] as const) next[field] = next[field].trim();
    next.name ||= next.hostname;
    if (!vnc) next.port = Number(port());
    else if (Number(port()) !== (start.vnc_port ?? 5900)) next.vnc_port = Number(port());
    return next;
  };
  const check = (connecting = false): HostErrors & { key?: string } => {
    const found: HostErrors & { key?: string } = validateHost({ ...result(), port: port() });
    if (found.hostname) delete found.name; // the name follows the address
    if (vnc) delete found.username;
    else if (connecting && !draft.username.trim() && !found.username) found.username = "Enter the username to sign in with.";
    if (!vnc && signIn() === "vault" && !keys().some((key) => key.id === chosenKey()) && !(base && same(base.auth, draft.auth))) found.key = "Choose a key.";
    return found;
  };
  const blur = (field: HostField) => { if (String(field === "port" ? port() : draft[field]).trim()) setErrors(field, check()[field]); };
  const set = (field: "name" | "hostname" | "username") => (event: InputEvent & { currentTarget: HTMLInputElement }) => {
    setDraft(field, event.currentTarget.value);
    setErrors(field, undefined);
  };
  /** Take a pasted "ssh john@web -p 2222" apart. */
  const spread = (text: string): boolean => {
    const parts = vnc ? undefined : splitAddress(text);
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
    // The change is on screen already. When the Hub refuses it, offer the text back.
    Promise.all(work).catch((error) => toast(errorText(error), { kind: "error", action: { label: "Edit again", run: () => openOverlay({ kind: "host", host: base, draft: next }) } }));
    if (andConnect) connect(next);
  };
  const close = () => {
    if (done) return;
    const next = result();
    const changed = !same(next, { ...start, name: start.name || next.hostname });
    done = true;
    props.onClose();
    if (changed) toast("Your changes are not saved.", { action: { label: "Continue editing", run: () => openOverlay({ kind: "host", host: base, draft: next }) } });
  };

  const kept = () => {
    const parts = [
      ...(draft.port_forwards.length ? [plural(draft.port_forwards.length, "port forward")] : []),
      ...(draft.jump_host_id ? [`the jump host ${findHost(draft.jump_host_id)?.name ?? ""}`.trim()] : []),
      ...(draft.agent_forwarding ? ["agent forwarding"] : []),
    ];
    return parts.length ? new Intl.ListFormat("en", { type: "conjunction" }).format(parts) : undefined;
  };
  const connectFirst = props.focus === "username";
  /** With the address filled in, the username is what comes next. */
  const atUsername = connectFirst || (!base && !vnc && Boolean(start.hostname) && !start.username);
  // The main button is the last one.
  const buttons = () => {
    const connects = <Button type={connectFirst ? "submit" : "button"} variant={connectFirst ? "primary" : undefined} onClick={() => { if (!connectFirst) save(true); }}>Save and connect</Button>;
    const saves = <Button type={connectFirst ? "button" : "submit"} variant={connectFirst ? undefined : "primary"} onClick={() => { if (connectFirst) save(); }}>Save host</Button>;
    return vnc || (base && !connectFirst) ? saves : connectFirst ? [saves, connects] : [connects, saves];
  };

  return (
    <Dialog title={base ? `Edit ${base.name}` : "New host"} width={540} onClose={close} onSubmit={() => save(connectFirst)} footer={<>
      <Show when={base}><Button variant="ghost" class="start delete" icon="trash" onClick={() => { done = true; props.onClose(); removeHost(base!); }}>Delete</Button></Show>
      <Button onClick={close}>Cancel</Button>
      {buttons()}
    </>}>
      <div class="fields" ref={form} onKeyDown={(event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); save(connectFirst); } }}>
        <div class="two-thirds">
          <Field label="Address" error={errors.hostname} hint={left() && <>Left out: <span class="mono">{left()}</span></>}>
            {(id) => <input id={id} class="input code" type="text" inputmode="url" autofocus={!atUsername} autocomplete="off" autocapitalize="off" spellcheck={false} placeholder="server.example.com" value={draft.hostname}
              onInput={set("hostname")} onBlur={() => { if (!spread(draft.hostname)) blur("hostname"); }}
              onPaste={(event) => { if (spread(event.clipboardData?.getData("text") ?? "")) event.preventDefault(); }} />}
          </Field>
        </div>
        <div class="third">
          <Field label={vnc ? "VNC port" : "Port"} error={errors.port}>
            {(id) => <input id={id} class="input code" type="text" inputmode="numeric" autocomplete="off" maxlength={5} value={port()} onInput={(event) => { setPort(event.currentTarget.value); setErrors("port", undefined); }} onBlur={() => blur("port")} />}
          </Field>
        </div>
        <Show when={!vnc}>
          <div class="half">
            <Field label="Username" error={errors.username} hint={connectFirst ? "Portal Hub needs a username to sign in." : undefined}>
              {(id) => <input id={id} class="input code" type="text" autofocus={atUsername} autocomplete="off" autocapitalize="off" spellcheck={false} value={draft.username} onInput={set("username")} onBlur={() => blur("username")} />}
            </Field>
          </div>
        </Show>
        <div classList={{ half: !vnc }}>
          <Field label="Name" optional error={errors.name}>
            {(id) => <input id={id} class="input" type="text" autocomplete="off" spellcheck={false} placeholder={draft.hostname.trim()} value={draft.name} onInput={set("name")} />}
          </Field>
        </div>
        <Show when={!vnc}>
          <div class="half">
            <Field label="Sign in with">
              {(id) => (
                <select id={id} class="select" value={signIn()} onChange={(event) => chooseSignIn(event.currentTarget.value as SignIn)}>
                  <option value="vault">Vault key</option>
                  <option value="agent">Default key</option>
                  <option value="password">Password</option>
                  <Show when={signInOf(start.auth) === "file"}><option value="file">Key file on your computer</option></Show>
                  <Show when={signInOf(start.auth) === "prompts"}><option value="prompts">Questions from the server</option></Show>
                </select>
              )}
            </Field>
          </div>
          <div class="half">
            <Show when={signIn() === "vault"} fallback={<p class="field-hint sign-in-hint">{signInHint()}</p>}>
              <Show when={keys().length} fallback={
                <p class="field-hint sign-in-hint">Your vault has no keys yet. <button type="button" class="link" onClick={() => { close(); go({ page: "vault" }); }}>Open the vault</button></p>
              }>
                <Field label="Key" error={errors.key}>
                  {(id) => (
                    <select id={id} class="select" value={chosenKey() ?? ""} onChange={(event) => { setErrors("key", undefined); setDraft("auth", (auth) => ({ ...auth, vault_key_id: event.currentTarget.value }) as AuthMethod); }}>
                      <Show when={!keys().some((key) => key.id === chosenKey())}><option value={chosenKey() ?? ""}>{chosenKey() ? "A key that was deleted" : "Choose a key"}</option></Show>
                      <For each={keys()}>{(key) => <option value={key.id}>{key.name}</option>}</For>
                    </select>
                  )}
                </Field>
              </Show>
            </Show>
          </div>
        </Show>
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
        <Show when={vnc}><p class="kept"><Icon name="info" size={14} /><span>This is a remote desktop. It opens in the Portal desktop app, which also keeps its password and display settings.</span></p></Show>
        <Show when={!vnc && kept()}>{(text) => <p class="kept"><Icon name="info" size={14} /><span>Kept, but only used by Portal desktop: {text()}.</span></p>}</Show>
      </div>
    </Dialog>
  );
}
