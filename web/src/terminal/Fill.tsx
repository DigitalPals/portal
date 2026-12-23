import type { Terminal } from "@xterm/xterm";
import type { JSX } from "solid-js";
import type { Tab } from "../data/tabs";

/** Offers a password of the vault when the terminal asks for one. */
export default function Fill(_props: { tab: Tab; term: Terminal; send: (data: string) => void }): JSX.Element { return null; }
