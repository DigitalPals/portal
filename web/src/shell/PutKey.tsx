import { createMemo, createSignal, For, Show, type JSX } from "solid-js";
import { defaultKeyId } from "../data/connect";
import { hostOf, type Tab } from "../data/tabs";
import { byName } from "../lib/text";
import { Button, Dialog, Field } from "../ui";
import { isClosed } from "../vault/closed";
import { vaultKeys } from "../vault/entries";
import { placeOf, putFromTab } from "../vault/putKey";
import { VaultKeyEditor } from "./VaultKeyEditor";

const NEW = "new";

/** From a terminal that is open: the host lets a key in from now on. The default key only needs Enter. */
export function PutKey(props: { tab: Tab; onClose: () => void }): JSX.Element {
  const place = placeOf(props.tab);
  const keys = createMemo(() => vaultKeys().filter((key) => !isClosed(key)).toSorted(byName));
  const auth = hostOf(props.tab)?.auth;
  // The key that the host names already, for when it is not there yet, else the default.
  const first = [auth?.type === "public_key" ? auth.vault_key_id : undefined, defaultKeyId(), keys()[0]?.id];
  const [id, setId] = createSignal(first.find((id) => keys().some((key) => key.id === id)));
  const [making, setMaking] = createSignal(false);
  const put = () => {
    const key = keys().find((item) => item.id === id());
    if (!key) return setMaking(true);
    const { tab } = props;
    props.onClose();
    void putFromTab(key, tab);
  };
  return (<>
    <Dialog title={`Sign in to ${place} with a key`} onClose={props.onClose} onSubmit={put}
      description={`Portal puts the public half of the key on ${place}, over the connection of this terminal. Next time the key signs in, without a password.`}
      footer={<>
        <Button onClick={props.onClose}>Cancel</Button>
        <Button type="submit" variant="primary" icon="key" autofocus>{keys().length ? "Put key on host" : "Make a new key"}</Button>
      </>}>
      <Show when={keys().length} fallback={<p class="muted">Your vault has no key yet. This browser can make one.</p>}>
        <Field label="Key">
          {(field) => (
            <select id={field} class="select" value={id()} onChange={({ currentTarget: select }) => {
              if (select.value !== NEW) return setId(select.value);
              select.value = id() ?? "";
              setMaking(true);
            }}>
              <For each={keys()}>{(key) => <option value={key.id}>{key.name}</option>}</For>
              <option value={NEW}>Make a new key…</option>
            </select>
          )}
        </Field>
      </Show>
    </Dialog>
    <Show when={making()}><VaultKeyEditor make done={setId} onClose={() => setMaking(false)} /></Show>
  </>);
}
