import { createSignal, onCleanup, Show, untrack, type JSX } from "solid-js";
import { errorText } from "../lib/util";
import { Button, Dialog, Field, Icon, toast } from "../ui";
import { isClosed } from "../vault/closed";
import { addPassword, changePassword, passwordProblem, proofOf, vaultPassword } from "../vault/passwords";
import "../styles/vault.css";

/** Put a password in the vault. With `id` it takes the place of the one that is there. */
export function VaultPasswordEditor(props: { id?: string; done?: (id: string) => void; onClose: () => void }): JSX.Element {
  const entry = untrack(() => vaultPassword(props.id));
  const locked = entry && isClosed(proofOf(entry));
  const [name, setName] = createSignal("");
  const [text, setText] = createSignal("");
  const [shown, setShown] = createSignal(false);
  const [tried, setTried] = createSignal(false);
  const [failure, setFailure] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  let nameInput: HTMLInputElement | undefined;
  let input!: HTMLInputElement;
  // As far as a page can do that.
  const wipe = () => { setText(""); input.value = ""; };
  onCleanup(wipe);

  const save = async () => {
    setTried(true);
    if (busy()) return;
    if (!entry && !name().trim()) return nameInput!.focus();
    if (passwordProblem(text())) return input.focus();
    setBusy(true);
    setFailure("");
    try {
      let id = entry?.id;
      if (id) await changePassword(id, { password: text() });
      else id = await addPassword(name(), text());
      toast(entry ? `The vault has the new password of ${entry.name}` : `Added ${name().trim()}`, { kind: "ok" });
      const { done } = props;
      props.onClose();
      done?.(id);
    } catch (error) {
      setFailure(errorText(error));
      setBusy(false);
    }
  };

  return (
    <Dialog title={!entry ? "Add password" : locked ? `Type ${entry.name} in again` : `Change ${entry.name}`} width={460} onClose={props.onClose} onSubmit={save}
      description={!entry ? "It is encrypted in this browser before it goes to the server, and only your passkey opens it. When a terminal asks for a password, one tap types it."
        : locked ? "This password was added before a passkey reset, so your passkey can't open it."
        : "This changes what the vault has. On your hosts you change the password yourself."}
      footer={<>
        <span class="start editor-failure" role="alert">{failure()}</span>
        <Button onClick={props.onClose}>Cancel</Button>
        <Button type="submit" variant="primary" busy={busy()}>{busy() ? "Encrypting" : entry ? "Save password" : "Add password"}</Button>
      </>}>
      <div class="fields">
        <Show when={!entry}>
          <Field label="Name" error={tried() && !name().trim() ? "Give the password a name." : undefined}>
            {(id) => <input id={id} ref={nameInput} class="input" autofocus autocomplete="off" autocapitalize="off" spellcheck={false} maxlength={120} placeholder="john on the NAS" value={name()} onInput={(event) => setName(event.currentTarget.value)} />}
          </Field>
        </Show>
        <Field label="Password" error={tried() ? passwordProblem(text()) : undefined} hint={/^\s|\s$/.test(text()) ? "It begins or ends with a space." : undefined}>
          {(id) => (
            <div class="secret-input">
              <input id={id} ref={input} class="input code" type={shown() ? "text" : "password"} autofocus={Boolean(entry)} autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck={false}
                value={text()} onInput={(event) => setText(event.currentTarget.value)} />
              <button type="button" class="icon-btn small" aria-label={shown() ? "Hide the password" : "Show the password"} onClick={() => setShown(!shown())}><Icon name={shown() ? "eye-off" : "eye"} /></button>
            </div>
          )}
        </Field>
      </div>
    </Dialog>
  );
}
