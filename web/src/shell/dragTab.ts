const GAP = 4;
const START = 5;

/** How many tabs the dragged one has passed: a neighbour gives way once its middle is covered. */
export function dropIndex(boxes: { left: number; width: number }[], from: number, moved: number): number {
  const left = boxes[from]!.left + moved;
  const right = left + boxes[from]!.width;
  return boxes.reduce((to, box, at) => {
    const middle = box.left + box.width / 2;
    if (at < from && left < middle) return to - 1;
    if (at > from && right > middle) return to + 1;
    return to;
  }, from);
}

/** What happens below the strip, where the terminals are. `over` says whether the tab can go there. */
export interface Below { over(x: number, y: number): boolean; leave(): void; drop(): void }
const DEPTH = 26;

/**
 * Drag one tab along the strip. The tab stays under the pointer and its neighbours
 * slide aside; the list itself changes once, on release. Escape puts it back. Further down it
 * can go beside a terminal.
 */
export function dragTab(down: PointerEvent, node: HTMLElement, strip: HTMLElement, onActive: (active: boolean) => void, onDrop: (to: number) => void, below?: Below): void {
  const nodes = [...strip.children] as HTMLElement[];
  const from = nodes.indexOf(node);
  const boxes = nodes.map((item) => ({ left: item.offsetLeft, width: item.offsetWidth }));
  const own = boxes[from]!;
  const last = boxes.at(-1)!;
  const origin = down.clientX + strip.scrollLeft;
  let active = false, under = false;
  let to = from;
  let x = down.clientX;
  let frame = 0;

  const place = () => {
    const moved = under ? 0 : Math.max(boxes[0]!.left - own.left, Math.min(x + strip.scrollLeft - origin, last.left + last.width - own.left - own.width));
    to = dropIndex(boxes, from, moved);
    node.style.translate = `${moved}px`;
    nodes.forEach((item, at) => {
      if (at !== from) item.style.translate = at >= to && at < from ? `${own.width + GAP}px` : at <= to && at > from ? `${-own.width - GAP}px` : "";
    });
  };
  /** A long strip scrolls while the pointer rests near one of its ends. */
  const scroll = () => {
    const { left, right } = strip.getBoundingClientRect();
    const speed = x < left + 28 ? -8 : x > right - 28 ? 8 : 0;
    const before = strip.scrollLeft;
    if (speed) strip.scrollLeft += speed;
    if (strip.scrollLeft !== before) place();
    frame = requestAnimationFrame(scroll);
  };
  const onMove = (event: PointerEvent) => {
    x = event.clientX;
    const was = under;
    if (!event.buttons) return finish(false); // released before this file was there
    if (!active) {
      if (Math.abs(x - down.clientX) < START) return;
      active = true;
      node.setPointerCapture(event.pointerId);
      onActive(true);
      frame = requestAnimationFrame(scroll);
    }
    under = event.clientY > strip.getBoundingClientRect().bottom + DEPTH && (below?.over(x, event.clientY) ?? false);
    if (was && !under) below!.leave();
    place();
  };
  const finish = (drop: boolean) => {
    stop.abort();
    cancelAnimationFrame(frame);
    if (!active) return;
    const before = node.getBoundingClientRect().left;
    onActive(false);
    for (const item of nodes) item.style.translate = "";
    if (under) { if (drop) below!.drop(); else below!.leave(); }
    else if (drop && to !== from) onDrop(to);
    const offset = before - node.getBoundingClientRect().left;
    if (offset && !matchMedia("(prefers-reduced-motion: reduce)").matches) node.animate({ translate: [`${offset}px`, "0px"] }, { duration: 160, easing: "cubic-bezier(.2, .8, .2, 1)" });
  };
  const stop = new AbortController();
  const options = { signal: stop.signal };
  addEventListener("pointermove", onMove, options);
  addEventListener("pointerup", () => finish(true), options);
  addEventListener("pointercancel", () => finish(false), options);
  addEventListener("keydown", (event) => { if (event.key === "Escape" && active) { event.preventDefault(); event.stopPropagation(); finish(false); } }, { ...options, capture: true });
}
