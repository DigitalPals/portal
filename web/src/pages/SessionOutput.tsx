import { createResource, For, Show, type JSX } from "solid-js";
import type { HubSession } from "../api/types";
import { quickConnect } from "../data/connect";
import { sessionName } from "../data/names";
import { theme } from "../data/prefs";
import { clock, sessionOutput } from "../data/sessions";
import { sessionTarget } from "../data/tabs";
import { ago, errorText } from "../lib/util";
import { Button, Dialog, toast } from "../ui";

const LIMIT = 256 * 1024;

/** The last output of an ended session: read, select, copy. */
export function OutputDialog(props: { session: HubSession; onClose: () => void }): JSX.Element {
  const [output] = createResource(async () => {
    const [bytes, { transcript }] = await Promise.all([sessionOutput(props.session.session_id, LIMIT), import("../terminal/transcript")]);
    return { lines: await transcript(bytes, theme()), cut: bytes.length >= LIMIT };
  });
  const loaded = () => (output.error ? undefined : output());
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(loaded()!.lines.map((line) => line.map((span) => span.text).join("").trimEnd()).join("\n"));
      toast("Output copied.", { kind: "ok" });
    } catch (error) {
      toast(errorText(error), { kind: "error" });
    }
  };
  return (
    <Dialog title={`Last output of ${sessionName(props.session)}`} width={920} onClose={props.onClose} footer={<>
      <span class="start muted output-note">Ended {ago(props.session.ended_at, clock())}{loaded()?.cut ? ". Older output is not shown." : ""}</span>
      <Button icon="copy" disabled={!loaded()?.lines.length} onClick={copy}>Copy</Button>
      <Button variant="primary" icon="terminal" onClick={() => { props.onClose(); quickConnect(sessionTarget(props.session)); }}>Connect again</Button>
    </>}>
      <div class="output" tabindex={0} role="region" aria-label="Last output" aria-busy={output.loading}>
        <Show when={output.error}><p class="output-empty">{errorText(output.error)}</p></Show>
        <Show when={loaded()}>
          {(data) => (
            <Show when={data().lines.length} fallback={<p class="output-empty">This session printed nothing.</p>}>
              <pre ref={(node) => queueMicrotask(() => node.parentElement?.scrollTo(0, node.scrollHeight))}><For each={data().lines}>{(line) => <><For each={line}>{(span) => <span style={span.css}>{span.text}</span>}</For>{"\n"}</>}</For></pre>
            </Show>
          )}
        </Show>
      </div>
    </Dialog>
  );
}
