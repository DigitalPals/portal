// Keys the browser keeps for itself. In a normal window Ctrl+W closes the tab before the
// page hears of it; full screen is where every key can go to the shell.

interface KeyboardLock { lock?(codes: string[]): Promise<void>; unlock?(): void }
const keyboard = (): KeyboardLock | undefined => (navigator as { keyboard?: KeyboardLock }).keyboard;

/**
 * Escape is part of the list because full screen would end on every Escape in vim; with the
 * lock the browser asks to hold it. Tab is not: locking it would take Alt+Tab from the user.
 */
const LOCKED = ["Escape", "KeyW", "KeyT", "KeyN"];

/** `typing`: a connected terminal has the focus. */
export function installBrowserKeys(typing: () => boolean): () => void {
  const listeners = new AbortController(), { signal } = listeners;
  const onFullScreen = () => {
    if (document.fullscreenElement) void keyboard()?.lock?.(LOCKED).catch(() => {});
    else keyboard()?.unlock?.();
  };
  document.addEventListener("fullscreenchange", onFullScreen, { signal });
  onFullScreen();

  // Ask before closing only while Ctrl (or ⌘) is down in a terminal: then it is most likely
  // the Ctrl+W of someone deleting a word. The listener exists no longer than the key press.
  const ask = (event: BeforeUnloadEvent) => { if (typing()) event.preventDefault(); };
  const release = () => removeEventListener("beforeunload", ask);
  addEventListener("keydown", (event) => { if (event.key === "Control" || event.key === "Meta") addEventListener("beforeunload", ask); }, { signal, capture: true });
  addEventListener("keyup", (event) => { if (!event.ctrlKey && !event.metaKey) release(); }, { signal, capture: true });
  addEventListener("blur", release, { signal });
  return () => { listeners.abort(); release(); keyboard()?.unlock?.(); };
}
