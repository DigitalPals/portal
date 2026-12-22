import { createSignal, Show, untrack, type JSX } from "solid-js";
import type { HostGroup } from "../api/types";
import { newGroup, saveGroup } from "../data/hosts";
import { plain } from "../data/patch";
import { sync } from "../data/sync";
import { Button, Dialog, Field } from "../ui";
import { report } from "./actions";
import { removeGroup } from "./remove";
import "../styles/overlays.css";

/** Name a new group, or rename or delete one. */
export function GroupEditor(props: { group?: HostGroup; onClose: () => void }): JSX.Element {
  const group = untrack(() => props.group && plain(props.group));
  const [name, setName] = createSignal(group?.name ?? "");
  const [error, setError] = createSignal<string>();
  let input!: HTMLInputElement;
  const save = () => {
    const text = name().trim();
    const taken = sync.services.hosts.payload.groups.some((item) => item.id !== group?.id && item.name === text && item.parent_id === group?.parent_id);
    setError(!text ? "Enter a name." : taken ? "There is a group with this name already." : undefined);
    if (error()) return input.focus();
    props.onClose();
    report(saveGroup({ ...(group ?? newGroup()), name: text }, group));
  };
  return (
    <Dialog title={group ? "Rename group" : "New group"} width={380} onClose={props.onClose} onSubmit={save} footer={<>
      <Show when={group}><Button variant="ghost" class="start delete" icon="trash" onClick={() => { props.onClose(); removeGroup(group!); }}>Delete</Button></Show>
      <Button onClick={props.onClose}>Cancel</Button>
      <Button type="submit" variant="primary">{group ? "Rename" : "Create group"}</Button>
    </>}>
      <Field label="Name" error={error()}>
        {(id) => <input ref={(node) => { input = node; queueMicrotask(() => node.select()); }} id={id} class="input" type="text" autofocus autocomplete="off" value={name()} onInput={(event) => { setName(event.currentTarget.value); setError(undefined); }} />}
      </Field>
    </Dialog>
  );
}
