import type { Terminal } from "@xterm/xterm";

// xterm.js knows mice only. A finger scrolls with momentum; held still it selects the
// word below it, and dragging on makes the selection longer.

const HOLD = 450;
const SLOP = 10;

export function installTouch(host: HTMLElement, term: Terminal, openMenu: (x: number, y: number) => void): () => void {
  const listeners = new AbortController();
  const options = { signal: listeners.signal, passive: false } as const;
  let hold: ReturnType<typeof setTimeout> | undefined;
  let glide = 0;
  let mode: "none" | "maybe" | "scroll" | "select" = "none";
  let start = { x: 0, y: 0 }, last = { x: 0, y: 0, at: 0 };
  let speed = 0, rest = 0;

  const screen = () => term.element!.querySelector<HTMLElement>(".xterm-screen")!;
  const point = (touch: Touch) => ({ x: touch.clientX, y: touch.clientY });

  function mouse(target: EventTarget, type: string, at: { x: number; y: number }, detail = 0): void {
    // Shift (Option on a Mac) selects even when the program uses the mouse.
    const force = term.modes.mouseTrackingMode !== "none";
    target.dispatchEvent(new MouseEvent(type, {
      bubbles: true, cancelable: true, view: window, detail, clientX: at.x, clientY: at.y,
      button: 0, buttons: type === "mouseup" ? 0 : 1, shiftKey: force, altKey: force,
    }));
  }

  /** Scroll by pixels; what is less than a line waits for the next move. */
  function scroll(pixels: number, at: { x: number; y: number }): void {
    const height = screen().clientHeight / term.rows;
    rest += pixels;
    const lines = Math.trunc(rest / height);
    if (!lines) return;
    rest -= lines * height;
    if (term.buffer.active.type === "normal" && term.modes.mouseTrackingMode === "none") return term.scrollLines(lines);
    // Full-screen programs get what a mouse wheel would send them.
    for (let line = 0; line < Math.abs(lines); line++) {
      screen().dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaMode: 1, deltaY: Math.sign(lines), clientX: at.x, clientY: at.y }));
    }
  }

  function select(): void {
    const typing = document.activeElement === term.textarea;
    mode = "select";
    navigator.vibrate?.(8);
    mouse(screen(), "mousedown", start, 2);
    // xterm.js takes the focus, which would bring up the keyboard.
    if (!typing) term.blur();
  }

  host.addEventListener("touchstart", (event) => {
    cancelAnimationFrame(glide);
    clearTimeout(hold);
    if (event.touches.length !== 1) { mode = "none"; return; }
    start = point(event.touches[0]!);
    last = { ...start, at: event.timeStamp };
    speed = rest = 0;
    mode = "maybe";
    hold = setTimeout(select, HOLD);
  }, options);

  host.addEventListener("touchmove", (event) => {
    if (mode === "none") return;
    event.preventDefault();
    const at = point(event.touches[0]!);
    if (mode === "maybe") {
      if (Math.hypot(at.x - start.x, at.y - start.y) < SLOP) return;
      clearTimeout(hold);
      mode = "scroll";
    }
    if (mode === "select") mouse(document, "mousemove", at);
    else {
      const elapsed = Math.max(1, event.timeStamp - last.at);
      speed = speed * 0.6 + ((last.y - at.y) / elapsed) * 0.4;
      scroll(last.y - at.y, at);
    }
    last = { ...at, at: event.timeStamp };
  }, options);

  const finish = (event: TouchEvent) => {
    clearTimeout(hold);
    const was = mode;
    mode = "none";
    if (was === "select") {
      event.preventDefault();
      mouse(document, "mouseup", last);
      openMenu(last.x, last.y);
    } else if (was === "scroll") {
      event.preventDefault();
      if (event.timeStamp - last.at > 60 || Math.abs(speed) < 0.1) return;
      let before = performance.now();
      const step = (now: number) => {
        const elapsed = Math.min(40, now - before);
        before = now;
        speed *= 0.997 ** elapsed;
        scroll(speed * elapsed, last);
        if (Math.abs(speed) > 0.03) glide = requestAnimationFrame(step);
      };
      glide = requestAnimationFrame(step);
    }
  };
  host.addEventListener("touchend", finish, options);
  host.addEventListener("touchcancel", () => { clearTimeout(hold); mode = "none"; }, options);
  // Android opens its own menu on a long press; ours comes when the finger lifts.
  host.addEventListener("contextmenu", (event) => {
    if (mode !== "none" && event.isTrusted) { event.preventDefault(); event.stopImmediatePropagation(); }
  }, { ...options, capture: true });

  return () => { listeners.abort(); clearTimeout(hold); cancelAnimationFrame(glide); };
}
