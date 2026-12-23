import { createContext } from "solid-js";

/** Whether dialogs have to wait out of sight, with everything that is typed in them. Apart from them, because the first page only needs this. */
export const Resting = createContext<() => boolean>(() => false);
