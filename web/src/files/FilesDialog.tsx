import type { JSX } from "solid-js";
import type { Tab } from "../data/tabs";
import { Dialog } from "../ui";

/** Look around on a host, upload and download. */
export const FilesDialog = (props: { tab: Tab; files?: File[]; path?: string; onClose: () => void }): JSX.Element => (
  <Dialog title={`Files on ${props.tab.name}`} onClose={props.onClose} />
);
