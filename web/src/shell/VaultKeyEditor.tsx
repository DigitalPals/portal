import { createResource, createSignal, Match, Show, Switch, type JSX } from "solid-js";
import type { VaultKey } from "../api/types";
import { hasPassphrase, keyType } from "../lib/text";
import { errorText } from "../lib/util";
import { Button, Dialog, Field, Icon, Segmented, toast } from "../ui";
import { vaultKey } from "../vault/entries";
import { canMakeKeys, makeKey } from "../vault/makeKey";
import { cleanPrivateKey, keyDetails } from "../vault/openssh";
import { addVaultKey, FIRST_600, KEEP_SAFE, reopenVaultKey, saveKeyFile } from "../vault/manage";
import { openOverlay } from "./overlays";
import "../styles/vault.css";

interface Checked { problem?: string; type?: string; print?: string; passphrase?: boolean }

/** What the pasted text is, or what is wrong with it. */
async function check(text: string): Promise<Checked> {
  try {
    const key = cleanPrivateKey(text);
    const details = await keyDetails(key);
    return { type: details ? `${keyType(details.algorithm)} key` : "Private key", print: details?.fingerprint, passphrase: hasPassphrase(key) };
  } catch (error) {
    return { problem: errorText(error) };
  }
}

// The private key stays in these signals only and goes away with the dialog.

interface Made { id: string; name: string; file: string }

export function VaultKeyEditor(props: { reopen?: VaultKey; make?: boolean; done?: (id: string) => void; onClose: () => void }): JSX.Element {
  const [made, setMade] = createSignal<Made>();
  return <Show when={made()} fallback={<Editor {...props} onMade={setMade} />}>{(key) => <Ready {...key()} done={props.done} onClose={props.onClose} />}</Show>;
}

function Editor(props: { reopen?: VaultKey; make?: boolean; done?: (id: string) => void; onMade: (key: Made) => void; onClose: () => void }): JSX.Element {
  // A phone has no key files.
  const [way, setWay] = createSignal<"file" | "make">(!props.reopen && (props.make ?? matchMedia("(pointer: coarse)").matches) ? "make" : "file");
  const making = () => way() === "make";
  const [able] = createResource(canMakeKeys);
  const unable = () => making() && able.latest === false;
  const [name, setName] = createSignal(props.reopen?.name ?? "");
  const [text, setText] = createSignal("");
  const [tried, setTried] = createSignal(false);
  const [failure, setFailure] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [over, setOver] = createSignal(false);
  const [checked] = createResource<Checked, { text: string }>(() => ({ text: text() }), (source) => check(source.text), { initialValue: {} });
  // Someone who types slowly should not be told off at the first letter.
  const problem = () => (tried() || text().trim().length > 20 ? checked.latest.problem : undefined);
  let nameInput: HTMLInputElement | undefined;
  let keyInput!: HTMLTextAreaElement;
  let picker!: HTMLInputElement;

  const load = async (file: File | undefined) => {
    if (!file) return;
    setFailure("");
    if (file.size > 64 * 1024) return setFailure(`${file.name} is too large for a private key.`);
    setText(await file.text());
    if (!name().trim()) setName(file.name.replace(/\.(pem|key|txt)$/, ""));
  };
  const save = async () => {
    setTried(true);
    if (unable() || busy()) return;
    if (!name().trim()) return nameInput?.focus();
    if (!making() && (await check(text())).problem) return keyInput.focus();
    setBusy(true);
    setFailure("");
    try {
      if (making()) {
        const title = name().trim(), file = await makeKey(title);
        return props.onMade({ id: await addVaultKey(title, file), name: title, file });
      }
      const id = props.reopen ? (await reopenVaultKey(props.reopen, text()), props.reopen.id) : await addVaultKey(name().trim(), text());
      toast(props.reopen ? `Your passkey opens ${name()} now` : `Added ${name().trim()}`, { kind: "ok" });
      const { done } = props;
      props.onClose();
      done?.(id);
    } catch (error) {
      setFailure(errorText(error));
      setBusy(false);
    }
  };

  return (
    <Dialog title={props.reopen ? `Unlock ${props.reopen.name} for your passkey` : "Add key"} width={580} onClose={props.onClose} onSubmit={save}
      description={props.reopen
        ? "This key was added before a passkey reset, so your passkey can't open it. Choose the same key file once."
        : making() ? "This browser makes an Ed25519 key and encrypts it before it goes to the server. Only your passkey opens it."
        : "The key is encrypted in this browser before it goes to the server. Only your passkey opens it, so keep the key file too: nobody can recover the key when you lose your passkey."}
      footer={<>
        <span class="start editor-failure" role="alert">{failure()}</span>
        <Button onClick={props.onClose}>Cancel</Button>
        <Button type="submit" variant="primary" busy={busy()} disabled={unable()}>{busy() ? "Encrypting" : props.reopen ? "Unlock key" : making() ? "Make key" : "Add key"}</Button>
      </>}>
      <div class="fields">
        <Show when={!props.reopen}>
          <Segmented label="Where the key comes from" value={way()} onChange={(next) => { setWay(next); setFailure(""); }} options={[{ value: "file", label: "Use a key file" }, { value: "make", label: "Make a new key" }]} />
        </Show>
        <Show when={!props.reopen} fallback={
          <p class="callout"><Icon name="key" /><span>Look on the computer where you use this key, usually in the folder <span class="mono">.ssh</span>.<Show when={props.reopen!.fingerprint}>{(print) => <> The fingerprint is <span class="mono key-print">{print()}</span></>}</Show></span></p>
        }>
          <Field label="Name" error={tried() && !name().trim() ? "Give the key a name." : undefined}>
            {(id) => <input id={id} ref={nameInput} class="input" autofocus autocomplete="off" autocapitalize="off" spellcheck={false} maxlength={120} placeholder={making() ? "john@portal" : "john@laptop"} value={name()} onInput={(event) => setName(event.currentTarget.value)} />}
          </Field>
        </Show>
        <Switch>
          <Match when={unable()}>
            <p class="callout" data-tone="warn"><Icon name="alert" /><span>This browser can't make keys yet. Update it, or use a key file: on a computer, <span class="mono">ssh-keygen -t ed25519</span> makes one.</span></p>
          </Match>
          <Match when={!making()}>
            <Field label="Private key" error={problem()} hint={
              <Show when={checked.latest.type} fallback="An OpenSSH or PEM private key, such as ~/.ssh/id_ed25519.">
                {(type) => <span class="key-ok"><Icon name="check" size={13} />{type()} {checked.latest.passphrase ? "with a passphrase. The terminal asks for it when you connect." : "without a passphrase."}</span>}
              </Show>
            }>
              {(id) => (
                <div class="key-drop" data-over={over() ? "" : undefined}
                  onDragOver={(event) => { if (event.dataTransfer?.types.includes("Files")) { event.preventDefault(); setOver(true); } }}
                  onDragLeave={() => setOver(false)}
                  onDrop={(event) => { if (!event.dataTransfer?.files.length) return; event.preventDefault(); setOver(false); void load(event.dataTransfer.files[0]); }}>
                  <textarea id={id} ref={keyInput} class="input code" rows={7} spellcheck={false} autocomplete="off" autocapitalize="off" value={text()}
                    placeholder={"-----BEGIN OPENSSH PRIVATE KEY-----"} onInput={(event) => setText(event.currentTarget.value)} />
                </div>
              )}
            </Field>
            <Show when={props.reopen && !props.reopen.fingerprint && checked.latest.print}>
              {(print) => <p class="callout" data-tone="warn"><Icon name="alert" /><span>The vault does not say which key {props.reopen!.name} is, so Portal can't compare it. This file is <span class="mono key-print">{print()}</span></span></p>}
            </Show>
            <div class="key-foot">
              <span class="field-hint fine-only">Paste it above, or drop the file on it.</span>
              <Button icon="folder" autofocus={Boolean(props.reopen)} onClick={() => picker.click()}>Choose file</Button>
              <input ref={picker} type="file" hidden onChange={(event) => { void load(event.currentTarget.files?.[0]); event.currentTarget.value = ""; }} />
            </div>
          </Match>
        </Switch>
      </div>
    </Dialog>
  );
}

/** A key that was just made is in the vault only. This is the moment to think of a copy. */
function Ready(props: Made & { done?: (id: string) => void; onClose: () => void }): JSX.Element {
  const [saved, setSaved] = createSignal(false);
  const save = () => { saveKeyFile(props.name, props.file); setSaved(true); };
  const close = () => { const { id, done } = props; props.onClose(); done?.(id); };
  const then = () => {
    const key = props.done ? undefined : vaultKey(props.id);
    close();
    if (key) openOverlay({ kind: "palette", scope: { ask: "put", key } });
  };
  return (
    <Dialog title={`${props.name} is in your vault`} width={500} onClose={close} onSubmit={then}
      description={props.done ? "Your passkey opens it in every browser." : "Your passkey opens it in every browser. Put it on a host, and you sign in there without a password."}
      footer={<>
        <Show when={!props.done}><Button onClick={close}>Done</Button></Show>
        <Button type="submit" variant="primary" icon={props.done ? undefined : "server"}>{props.done ? "Continue" : "Put on a host…"}</Button>
      </>}>
      <div class="callout" data-tone={saved() ? undefined : "warn"}>
        <Icon name={saved() ? "check" : "key"} />
        <div class="key-copy">
          <p>{saved() ? FIRST_600 : "There is no file of this key, and nobody can recover it when you lose your passkey. A copy helps then."} {KEEP_SAFE}</p>
          <Button icon="download" autofocus onClick={save}>{saved() ? "Save it again" : "Save a copy of the key file"}</Button>
        </div>
      </div>
    </Dialog>
  );
}
