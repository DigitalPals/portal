import { createEffect, type JSX } from "solid-js";
import { unsaved } from "../data/sync";
import { plural } from "../lib/text";
import { uploading } from "../lib/underway";
import { Button } from "../ui/controls";
import { Dialog } from "../ui/Dialog";

/** Signing out loses what is not saved yet and stops uploads, so that is asked first. */
export function Leaving(props: { answer: (leave: boolean) => void }): JSX.Element {
  // The changes made it to the server while the question was open.
  createEffect(() => { if (!unsaved() && !uploading()) props.answer(true); });
  const lost = () => (unsaved() ? `${plural(unsaved(), "change is", "changes are")} not saved yet. Signing out now loses ${unsaved() === 1 ? "it" : "them"}.` : "");
  const stopped = () => (uploading() ? `${plural(uploading(), "file is", "files are")} still on the way to a host. Signing out stops that.` : "");
  return (
    <Dialog title={unsaved() ? "Sign out without saving?" : "Stop the upload and sign out?"} onClose={() => props.answer(false)} description={`${lost()} ${stopped()}`.trim()}
      footer={<>
        <Button autofocus onClick={() => props.answer(false)}>Stay signed in</Button>
        <Button variant="danger" onClick={() => props.answer(true)}>Sign out</Button>
      </>} />
  );
}
