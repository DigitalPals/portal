import { createResource, createSignal, Show, type JSX } from "solid-js";
import type { VaultKey } from "../api/types";
import { hasPassphrase, keyType } from "../lib/text";
import { errorText } from "../lib/util";
import { Button, Dialog, Field, Icon, toast } from "../ui";
import { cleanPrivateKey, keyDetails } from "../vault/openssh";
import { addVaultKey, reopenVaultKey } from "../vault/manage";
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

export function VaultKeyEditor(props: { reopen?: VaultKey; done?: () => void; onClose: () => void }): JSX.Element {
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
    if (!name().trim()) return nameInput?.focus();
    if ((await check(text())).problem) return keyInput.focus();
    setBusy(true);
    setFailure("");
    try {
      if (props.reopen) await reopenVaultKey(props.reopen, text());
      else await addVaultKey(name().trim(), text());
      toast(props.reopen ? `Your passkey opens ${name()} now` : `Added ${name().trim()}`, { kind: "ok" });
      const { done } = props;
      props.onClose();
      done?.();
    } catch (error) {
      setFailure(errorText(error));
      setBusy(false);
    }
  };

  return (
    <Dialog title={props.reopen ? `Unlock ${props.reopen.name} for your passkey` : "Add key"} width={580} onClose={props.onClose} onSubmit={save}
      description={props.reopen
        ? "This key was added in Portal desktop or before a passkey reset, so your passkey can't open it. Choose the same key file once. Portal desktop keeps its own copy."
        : "The key is encrypted in this browser before it goes to the Hub. Only your passkey opens it, so keep the key file too: nobody can recover the key when you lose your passkey."}
      footer={<>
        <span class="start editor-failure" role="alert">{failure()}</span>
        <Button onClick={props.onClose}>Cancel</Button>
        <Button type="submit" variant="primary" busy={busy()}>{busy() ? "Encrypting" : props.reopen ? "Unlock key" : "Add key"}</Button>
      </>}>
      <div class="fields">
        <Show when={!props.reopen} fallback={
          <p class="callout"><Icon name="key" /><span>Look on the computer where you use this key, usually in the folder <span class="mono">.ssh</span>.<Show when={props.reopen!.fingerprint}>{(print) => <> The fingerprint is <span class="mono key-print">{print()}</span></>}</Show></span></p>
        }>
          <Field label="Name" error={tried() && !name().trim() ? "Give the key a name." : undefined}>
            {(id) => <input id={id} ref={nameInput} class="input" autofocus autocomplete="off" maxlength={120} placeholder="john@laptop" value={name()} onInput={(event) => setName(event.currentTarget.value)} />}
          </Field>
        </Show>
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
      </div>
    </Dialog>
  );
}
