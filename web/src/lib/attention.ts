import { createSignal } from "solid-js";

// Whether the owner is looking at Portal: its page is on screen, has the focus, and somebody
// touched it lately. What happens in a terminal that they look at needs no alert. Without
// "lately", a computer that is left on would keep every alert from their phone.

/** Long enough to read an answer without scrolling. */
export const AWAY = 3 * 60_000;
const visible = () => document.visibilityState === "visible";
let touched = performance.now();
const now = () => visible() && document.hasFocus() && performance.now() - touched < AWAY;
const [looking, setLooking] = createSignal(now());
export { looking };

let timer: ReturnType<typeof setTimeout> | undefined;
function update(): void {
  setLooking(now());
  clearTimeout(timer);
  if (looking()) timer = setTimeout(update, AWAY - (performance.now() - touched) + 50);
}
const touch = () => { touched = performance.now(); if (!looking()) update(); };
update();
// Coming back to the page counts too.
document.addEventListener("visibilitychange", () => (visible() ? touch() : update()));
for (const type of ["focus", "pageshow"]) addEventListener(type, touch);
for (const type of ["blur", "pagehide"]) addEventListener(type, update);
for (const type of ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"]) addEventListener(type, touch, { capture: true, passive: true });
