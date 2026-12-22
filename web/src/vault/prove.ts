import { createSignal } from "solid-js";
import type { VaultKey } from "../api/types";
import { plain } from "../data/patch";
import { sync } from "../data/sync";
import type { Bytes } from "./bytes";
import type { Proof } from "./cipher";
import { checkInWorker } from "./client";
import type { VaultAccess } from "./vault";

// Is a vault secret the right one? Whoever is signed in to the Hub can approve a
// request with a secret of their own, and keys added after that would be encrypted
// for them. So a secret has to open what is in the vault already, and all of it:
// they can also add an entry of their own. Loaded when there is an approval to open.

export { openStored } from "./wrap";

export const FOREIGN = "The access this browser got does not open your vault, so it was not used. If you approved it yourself, ask again and approve it on a device where your keys work. If you did not, someone else may use your Hub: reset your passkey in Portal desktop.";

/** A key or a remote desktop password. Other clients wrote it, so anything can be missing. */
export type Entry = Partial<VaultKey> & { kind?: string };
/** What an approval opens and what it does not, while the owner decides about it. */
const [question, setQuestion] = createSignal<{ approval: string; opens: Entry[]; closed: Entry[] }>();
export { question };

const entries = (): Entry[] => {
  const { keys, secrets } = sync.services.vault.payload;
  return plain([keys, secrets]).flatMap((list) => list ?? []).map((entry) => entry ?? {}) as Entry[];
};
const proof = ({ encryption, fingerprint }: Entry): Proof => ({ encryption, fingerprint });
/** Results so far, so that a change in the vault only takes a try of what changed. */
let known: { approval: string; opens: Map<string, boolean> } | undefined;

/** `accepted`: this approval opened the vault before, or the owner uses it anyway. */
export async function prove(candidate: Bytes, approval: string, accepted: () => boolean): Promise<VaultAccess & ("unlocked" | "doubt" | "empty") | "foreign"> {
  if (known?.approval !== approval) known = { approval, opens: new Map() };
  const { opens } = known;
  // The vault can change during a check, so it is read again after each one.
  for (;;) {
    // An older proof says nothing here: the first key can come with a new secret.
    if (sync.ready && !sync.services.vault.payload.keys.length) return "empty";
    if (accepted()) return "unlocked";
    const all = entries().map((entry) => ({ entry, id: JSON.stringify(proof(entry)) }));
    const left = all.filter(({ id }) => !opens.has(id));
    if (left.length) {
      const results = await checkInWorker(left.map(({ entry }) => proof(entry)), () => candidate);
      left.forEach(({ id }, at) => opens.set(id, results[at]!));
      continue;
    }
    const [good, bad] = [true, false].map((open) => all.filter(({ id }) => opens.get(id) === open).map(({ entry }) => entry)) as [Entry[], Entry[]];
    if (!bad.length) return "unlocked";
    if (!good.length) return "foreign";
    setQuestion({ approval, opens: good, closed: bad });
    return "doubt";
  }
}
