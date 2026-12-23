import { createSignal } from "solid-js";

// Whether the owner is looking at Portal: its page is on screen and has the focus. What
// happens in a terminal that they look at needs no alert.

const now = () => document.visibilityState === "visible" && document.hasFocus();
const [looking, setLooking] = createSignal(now());
export { looking };

const update = () => setLooking(now());
document.addEventListener("visibilitychange", update);
for (const type of ["focus", "blur", "pageshow", "pagehide"]) addEventListener(type, update);
