// The server tells open browsers at once that something changed. What it is now, whoever
// cares asks for itself. `sync.ts` reads the stream, because it also decides when to open it again.

/** sessions: the list of sessions or what runs in one. facts: what the server knows about a host. */
export type LiveEvent = "sessions" | "facts";

const handlers = new Map<string, Set<() => void>>();

/** Returns a function that stops listening. */
export function onLive(type: LiveEvent, handler: () => void): () => void {
  const all = handlers.get(type) ?? handlers.set(type, new Set()).get(type)!;
  all.add(handler);
  return () => { all.delete(handler); };
}

export const announce = (type: string): void => handlers.get(type)?.forEach((handler) => handler());
