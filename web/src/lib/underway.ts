import { createSignal } from "solid-js";

/** Files that are on their way to a host. Signing out stops them. Set by files/transfers.ts, which loads late. */
export const [uploading, setUploading] = createSignal(0);
