import { createEffect, Show, type JSX } from "solid-js";
import type { Tab } from "../data/tabs";
import { IconButton } from "../ui/controls";
import { visible } from "./paths";
import { stopUploads, uploadsOf } from "./transfers";
import "../styles/files.css";

/** The files that are on their way to a host. In a corner of its terminal, and in the dialog with its files. */
export default function Transfers(props: { tab: Tab; /** It came or went. */ moved?: () => void }): JSX.Element {
  const now = () => uploadsOf(props.tab)[0];
  createEffect(() => { now(); props.moved?.(); });
  /** How many files there are in all, and which one this is. */
  const count = () => uploadsOf(props.tab).reduce((sum, { files }) => sum + files.length, 0);
  return (
    <Show when={now()}>
      {(upload) => (
        <div class="transfer">
          <p role="status">
            <span class="truncate">{upload().saving ? "Saving" : "Uploading"} {visible(upload().files[upload().at]!.file.name)}</span>
            <Show when={count() > 1}><span class="transfer-count">{upload().at + 1} of {count()}</span></Show>
          </p>
          <IconButton icon="x" class="small" label={count() > 1 ? "Stop all uploads" : "Stop the upload"} onClick={() => stopUploads(props.tab.id)} />
          {/* Empty files are done at once. */}
          <progress value={upload().sent} max={upload().size || 1} aria-label="Uploaded" />
        </div>
      )}
    </Show>
  );
}
