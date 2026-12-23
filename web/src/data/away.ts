import { createEffect, createRoot, untrack } from "solid-js";
import { request } from "../api/http";
import { checkSession, device, lock, session } from "../api/session";
import { go } from "../lib/router";
import { readStorage, writeStorage } from "../lib/util";
import { closeOverlay, overlay, type Overlay } from "../shell/overlays";

// Portal locks when nobody has used it for a while. The server decides that, so it hears
// when somebody touches, types or clicks. This page keeps an eye on the time as well: a
// phone that wakes up must not show anything while the server is still being asked, and
// a laptop that is offline can't ask.

const MINUTE = 60_000;
/** After a failure. */
const AGAIN = 10_000;
/** The time that a request may take, so that the page never thinks so before the server does. */
const SPARE = 5000;
/** All tabs of this browser have one sign-in, so they share when it was used. */
const KEY = "portal.used";

/** These wait behind the lock, with what is typed in them. Every other dialog closes: it can hold a key or a password. */
const WAIT: Overlay["kind"][] = ["host", "group", "snippet"];

/** When the server said that Portal is open. */
let open = 0;
const used = (): number => readStorage(localStorage, KEY, 0);

/** Tell the server, once a minute at most. */
function tell(): void {
  const ago = Date.now() - used();
  // A clock that was set back must not keep this quiet.
  if (session().state !== "signed-in" || (ago >= 0 && ago < MINUTE)) return;
  writeStorage(localStorage, KEY, Date.now());
  request("POST", "/api/web/session/active", device()).catch(() => writeStorage(localStorage, KEY, Date.now() - MINUTE + AGAIN));
}

/** Nobody was here for longer than the lock allows. */
function isOver(): boolean {
  const now = session();
  const after = now.state === "signed-in" && now.user.lock_after_minutes;
  return after ? Date.now() - Math.max(used(), open) > after * MINUTE + SPARE : false;
}

/** `asked`: somebody came back to the page. Then a locked one also looks whether another tab has opened Portal. */
function look(asked: boolean): void {
  if (document.visibilityState !== "visible") return;
  const over = isOver();
  if (over) lock();
  if (over || (asked && session().state === "locked")) void checkSession();
}

export function watchUse(): void {
  for (const type of ["pointerdown", "keydown"]) addEventListener(type, tell, { capture: true, passive: true });
  const back = () => look(true);
  document.addEventListener("visibilitychange", back);
  for (const type of ["pageshow", "focus", "online"]) addEventListener(type, back);
  setInterval(() => look(false), MINUTE / 2);
  // A tap on an alert, also behind the lock: the terminal shows once Portal is open. Without an answer
  // the service worker loads the page again, and what was half written in it is gone.
  navigator.serviceWorker?.addEventListener("message", ({ data, ports }) => {
    if (data?.type !== "open") return;
    go({ tab: data.session });
    ports[0]?.postMessage(true);
  });
  navigator.serviceWorker?.startMessages();
  createRoot(() => createEffect(() => {
    const { state } = session();
    if (state === "signed-in") open = Date.now();
    if (state !== "locked") return;
    // A menu lies above everything, also when it belongs to a dialog that waits.
    for (const menu of document.querySelectorAll<HTMLElement>(":popover-open")) menu.hidePopover();
    const dialog = untrack(overlay);
    if (dialog && !WAIT.includes(dialog.kind)) closeOverlay();
  }));
}
