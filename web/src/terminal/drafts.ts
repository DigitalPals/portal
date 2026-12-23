import { createEffect, createRoot } from "solid-js";
import { session } from "../api/session";

// What was written in the text box and not sent yet, by session. In memory only: it can hold anything.

const drafts = new Map<string, string>();
export const draftOf = (id: string): string => drafts.get(id) ?? "";
export const keepDraft = (id: string, text: string): void => { if (text) drafts.set(id, text); else drafts.delete(id); };
/** A new session takes the place of one that ended. */
export const moveDraft = (from: string, to: string): void => { keepDraft(to, draftOf(from)); keepDraft(from, ""); };

createRoot(() => createEffect(() => { if (session().state === "signed-out") drafts.clear(); }));
