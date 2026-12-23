import type { Tab } from "../data/tabs";
import { openOverlay } from "../shell/overlays";

/** The files of the host behind a terminal. `files` wait there to be uploaded; `path` is a folder or a file to start at. */
export const openFiles = (tab: Tab, options: { files?: File[]; path?: string } = {}): void => openOverlay({ kind: "files", tab, ...options });
