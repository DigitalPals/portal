import { createEffect, type JSX } from "solid-js";
import { unsaved } from "../data/sync";
import { plural } from "../lib/text";
import { Button } from "../ui/controls";
import { Dialog } from "../ui/Dialog";

/** Signing out loses what is not saved yet, so that is asked first. */
export function Leaving(props: { answer: (leave: boolean) => void }): JSX.Element {
  // The changes made it to the server while the question was open.
  createEffect(() => { if (!unsaved()) props.answer(true); });
  return (
    <Dialog title="Sign out without saving?" onClose={() => props.answer(false)}
      description={`${plural(unsaved(), "change is", "changes are")} not saved yet. Signing out now loses ${unsaved() === 1 ? "it" : "them"}.`}
      footer={<>
        <Button autofocus onClick={() => props.answer(false)}>Stay signed in</Button>
        <Button variant="danger" onClick={() => props.answer(true)}>Sign out</Button>
      </>} />
  );
}
