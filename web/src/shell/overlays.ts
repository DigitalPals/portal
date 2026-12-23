import { createSignal } from "solid-js";
import type { Host, HostGroup, Snippet, VaultKey } from "../api/types";
import type { Beside } from "../data/splits";
import type { Tab } from "../data/tabs";
import type { Question } from "./Ask";

// One overlay at a time, opened from anywhere, rendered by shell/Overlays.tsx.
/** Narrows the palette to one question. */
export type PaletteScope =
  /** Where does the new session go? */
  | { ask: "connect" }
  /** Which host to change? */
  | { ask: "edit" }
  /** Which host lets this key in from now on? */
  | { ask: "put"; key: VaultKey }
  /** Which snippet goes into the current terminal? */
  | { ask: "insert" }
  /** Which snippet runs in a new session on this host? */
  | { ask: "snippet"; host: Host }
  /** Where does this snippet run? */
  | { ask: "host"; snippet: Snippet }
  /** Which terminal goes beside this one? */
  | { ask: "beside"; tab: Tab; at: Beside };

export type Overlay =
  | { kind: "palette"; scope?: PaletteScope }
  | { kind: "shortcuts" }
  /** `left`: what a pasted ssh command said that a host has no place for. */
  /** `then`: what the host is for, once it is saved. */
  | { kind: "host"; host?: Host; focus?: "username"; draft?: Partial<Host>; left?: string; then?: (host: Host) => void }
  | { kind: "group"; group?: HostGroup }
  | { kind: "snippet"; snippet?: Snippet }
  /** `reopen`: a key that is in the vault but that the passkey does not open. `make`: a new one, not a file. */
  | { kind: "vault-key"; reopen?: VaultKey; make?: boolean; done?: (id: string) => void }
  /** `id`: change this one. */
  | { kind: "vault-password"; id?: string; done?: (id: string) => void }
  /** Which key signs in to the host of this terminal from now on? */
  | { kind: "put-key"; tab: Tab }
  | { kind: "files"; tab: Tab; files?: File[]; path?: string }
  | ({ kind: "ask" } & Question);

const [overlay, setOverlay] = createSignal<Overlay>();
export { overlay };
export const openOverlay = (next: Overlay): void => { setOverlay(next); };
export const closeOverlay = (): void => { setOverlay(undefined); };
