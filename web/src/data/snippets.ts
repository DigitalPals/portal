import type { Snippet } from "../api/types";
import { now } from "../lib/util";
import { applyChanges, plain, same } from "./patch";
import { edit, sync } from "./sync";

export const findSnippet = (id: string | undefined): Snippet | undefined =>
  sync.services.snippets.payload.snippets.find((snippet) => snippet.id === id);

/** A draft with every field the desktop requires. Not saved until `saveSnippet`. */
export function newSnippet(init: Partial<Snippet> = {}): Snippet {
  const at = now();
  return { id: crypto.randomUUID(), name: "", command: "", tags: [], host_ids: [], created_at: at, updated_at: at, ...plain(init) };
}

function tidy(snippet: Snippet): Snippet {
  snippet.name = snippet.name.trim();
  snippet.command = snippet.command.trim();
  snippet.description = snippet.description?.trim() || undefined;
  snippet.tags = snippet.tags.map((tag) => tag.trim()).filter(Boolean);
  return plain(snippet);
}

/** Add a snippet or save changes to one. `base` (the snippet when editing began) works like in `saveHost`. */
export function saveSnippet(draft: Snippet, base: Snippet | undefined = findSnippet(draft.id)): Promise<void> {
  const next = tidy(plain(draft));
  const before = base && plain(base);
  if (before && same({ ...before, updated_at: "" }, { ...next, updated_at: "" })) return Promise.resolve();
  next.updated_at = before ? now() : next.created_at;
  return edit("snippets", ({ snippets }) => {
    const found = snippets.find((snippet) => snippet.id === next.id);
    if (found) applyChanges(found, before ?? {}, next);
    else if (before) throw new Error(`${before.name} was deleted on another device.`);
    else snippets.push(plain(next));
  });
}

const places = new Map<string, number>();

export function deleteSnippet(id: string): Promise<void> {
  return edit("snippets", ({ snippets }) => {
    const at = snippets.findIndex((snippet) => snippet.id === id);
    if (at < 0) return;
    places.set(id, at);
    snippets.splice(at, 1);
  });
}

/** Undo `deleteSnippet`. */
export function restoreSnippet(snippet: Snippet): Promise<void> {
  const copy = plain(snippet);
  return edit("snippets", ({ snippets }) => {
    if (!snippets.some((item) => item.id === copy.id)) snippets.splice(places.get(copy.id) ?? snippets.length, 0, plain(copy));
  });
}
