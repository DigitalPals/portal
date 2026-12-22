import { createSignal, For, Show, type JSX } from "solid-js";
import { keyType } from "../lib/text";
import { Button, Icon } from "../ui";
import { refuseVaultAccess } from "../vault/manage";
import { question, type Entry } from "../vault/prove";
import { acceptVaultAccess } from "../vault/vault";
import { report } from "./actions";
import "../styles/overlays.css";

// The approval of this browser opens only a part of the vault. The Vault page and
// the dialog in front of a connection ask the same question.

export const Doubt = (): JSX.Element => (
  <>
    <p>This browser was approved, but not everything in your vault opens with that approval, so it is not used yet.</p>
    <div class="doubt">
      <Part title="Does not open" entries={question()?.closed} />
      <Part title="Opens" open entries={question()?.opens} />
    </div>
    <p class="callout" data-tone="warn"><Icon name="alert" /><span>
      <strong>Does something that does not open here still work in Portal desktop?</strong> Then refuse: someone else may have approved this browser, and could read every key you add here. If it fails there too, it is only damaged and you can delete it.
    </span></p>
  </>
);

const SHOWN = 5;
function Part(props: { title: string; open?: boolean; entries?: Entry[] }): JSX.Element {
  const Rows = (rows: { entries?: Entry[] }) => (
    <ul>
      <For each={rows.entries}>
        {(entry) => (
          <li>
            <Icon name={props.open ? "check" : "x"} size={14} />
            <div>
              <span class="truncate" title={entry.name}>{entry.name || "Without a name"}</span>
              <span class="muted">{entry.kind ? "Remote desktop password" : `${keyType(entry.algorithm)}${entry.algorithm ? " key" : ""}`}</span>
            </div>
          </li>
        )}
      </For>
    </ul>
  );
  const more = () => (props.entries?.length ?? 0) - SHOWN;
  return (
    <section data-open={props.open ? "" : undefined}>
      <h3>{props.title}<span class="muted">{props.entries?.length}</span></h3>
      <Rows entries={more() > 1 ? props.entries!.slice(0, SHOWN) : props.entries} />
      <Show when={more() > 1}><details><summary>{more()} more</summary><Rows entries={props.entries!.slice(SHOWN)} /></details></Show>
    </section>
  );
}

/** Refusing is the safe answer, so that is the main button. */
export function DoubtButtons(props: { autofocus?: boolean }): JSX.Element {
  const [busy, setBusy] = createSignal<"refuse" | "accept">();
  const act = (what: "refuse" | "accept", work: () => Promise<void>) => {
    if (busy()) return;
    setBusy(what);
    report(work().finally(() => setBusy(undefined)));
  };
  return (
    <>
      <Button variant="primary" autofocus={props.autofocus} busy={busy() === "refuse"} onClick={() => act("refuse", refuseVaultAccess)}>Refuse access</Button>
      <Button variant="danger" busy={busy() === "accept"} onClick={() => act("accept", () => acceptVaultAccess(question()!.approval))}>Use the vault anyway</Button>
    </>
  );
}
