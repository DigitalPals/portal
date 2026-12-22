import { createSignal } from "solid-js";
import type { Host, HostGroup, Snippet } from "../api/types";
import type { Question } from "./Ask";

// One overlay at a time, opened from anywhere, rendered by shell/Overlays.tsx.
/** Narrows the palette to one question. */
export type PaletteScope =
  /** Where does the new session go? */
  | { ask: "connect" }
  /** Which host to change? */
  | { ask: "edit" }
  /** Which snippet goes into the current terminal? */
  | { ask: "insert" }
  /** Which snippet runs in a new session on this host? */
  | { ask: "snippet"; host: Host }
  /** Where does this snippet run? */
  | { ask: "host"; snippet: Snippet };

export type Overlay =
  | { kind: "palette"; scope?: PaletteScope }
  | { kind: "shortcuts" }
  /** `left`: what a pasted ssh command said that a host has no place for. */
  | { kind: "host"; host?: Host; focus?: "username"; draft?: Partial<Host>; left?: string }
  | { kind: "group"; group?: HostGroup }
  | { kind: "snippet"; snippet?: Snippet }
  | { kind: "vault-key" }
  | ({ kind: "ask" } & Question)
  /** The host signs in with a vault key and the vault is not open in this browser. */
  | { kind: "unlock"; hostName: string; withoutKey: () => void; retry: () => void };

const [overlay, setOverlay] = createSignal<Overlay>();
export { overlay };
export const openOverlay = (next: Overlay): void => { setOverlay(next); };
export const closeOverlay = (): void => { setOverlay(undefined); };
