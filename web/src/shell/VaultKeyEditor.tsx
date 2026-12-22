import { createResource, createSignal, Show, type JSX } from "solid-js";
import { sync } from "../data/sync";
import { hasPassphrase, keyType } from "../lib/text";
import { errorText } from "../lib/util";
import { Button, Dialog, Field, Icon, toast } from "../ui";
import { cleanPrivateKey, keyDetails } from "../vault/openssh";
import { addVaultKey, FIRST_KEY } from "../vault/manage";
import "../styles/vault.css";

interface Checked { problem?: string; type?: string; passphrase?: boolean }

/** What the pasted text is, or what is wrong with it. */
async function check(text: string): Promise<Checked> {
  try {
    const key = cleanPrivateKey(text);
    const details = await keyDetails(key);
    return { type: details ? `${keyType(details.algorithm)} key` : "Private key", passphrase: hasPassphrase(key) };
  } catch (error) {
    return { problem: errorText(error) };
  }
}

// The private key stays in these signals only and goes away with the dialog.

export function VaultKeyEditor(props: { onClose: () => void }): JSX.Element {
  const [name, setName] = createSignal("");
  const [text, setText] = createSignal("");
  const [tried, setTried] = createSignal(false);
  const [failure, setFailure] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [over, setOver] = createSignal(false);
  const [checked] = createResource<Checked, { text: string }>(() => ({ text: text() }), (source) => check(source.text), { initialValue: {} });
  // Someone who types slowly should not be told off at the first letter.
  const problem = () => (tried() || text().trim().length > 20 ? checked.latest.problem : undefined);
  // Another device can delete the last key while this is open.
  const empty = () => !sync.services.vault.payload.keys.length;
  let nameInput!: HTMLInputElement;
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
    if (!name().trim()) return nameInput.focus();
    if ((await check(text())).problem) return keyInput.focus();
    setBusy(true);
    setFailure("");
    try {
      await addVaultKey(name().trim(), text());
      toast(`Added ${name().trim()}`, { kind: "ok" });
      props.onClose();
    } catch (error) {
      setFailure(errorText(error));
      setBusy(false);
    }
  };

  return (
    <Dialog title="Add key" width={580} onClose={props.onClose} onSubmit={save}
      description="The key is encrypted in this browser before it goes to the Hub. Only devices with vault access can read it."
      footer={<>
        <span class="start editor-failure" role="alert">{failure()}</span>
        <Button onClick={props.onClose}>Cancel</Button>
        <Button type="submit" variant="primary" disabled={empty()} busy={busy()}>{busy() ? "Encrypting" : "Add key"}</Button>
      </>}>
      <div class="fields">
        <Show when={empty()}><p class="callout" data-tone="warn" role="status"><Icon name="alert" /><span>Your vault has no keys any more. {FIRST_KEY}</span></p></Show>
        <Field label="Name" error={tried() && !name().trim() ? "Give the key a name." : undefined}>
          {(id) => <input id={id} ref={nameInput} class="input" autofocus autocomplete="off" maxlength={120} placeholder="john@laptop" value={name()} onInput={(event) => setName(event.currentTarget.value)} />}
        </Field>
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
        <div class="key-foot">
          <span class="field-hint fine-only">Paste it above, or drop the file on it.</span>
          <Button icon="folder" onClick={() => picker.click()}>Choose file</Button>
          <input ref={picker} type="file" hidden onChange={(event) => { void load(event.currentTarget.files?.[0]); event.currentTarget.value = ""; }} />
        </div>
      </div>
    </Dialog>
  );
}
