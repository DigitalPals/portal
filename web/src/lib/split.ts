// Terminals beside each other: where each one lies. No DOM, no state.

/** row: beside each other. column: on top of each other. With three or four it says where the second one goes. */
export type Direction = "row" | "column";
export interface Split {
  direction: Direction;
  /** Where the lines between the terminals are, as parts of the width and the height. */
  x: number; y: number;
}
/** As parts of the whole. */
export interface Box { left: number; top: number; width: number; height: number }
export interface Line { axis: "x" | "y"; box: Box }

/** More would be too small to work in. */
export const MOST = 4;
export const EVEN: Split = { direction: "row", x: 0.5, y: 0.5 };
/** A terminal keeps some room, wherever somebody drags the line. */
export const clamp = (part: number): number => Math.min(0.85, Math.max(0.15, part));

const box = (left: number, top: number, right: number, bottom: number): Box => ({ left, top, width: right - left, height: bottom - top });

export function boxes(count: number, { direction, x, y }: Split): Box[] {
  if (count < 2) return [box(0, 0, 1, 1)];
  const row = direction === "row";
  if (count === 2) return row ? [box(0, 0, x, 1), box(x, 0, 1, 1)] : [box(0, 0, 1, y), box(0, y, 1, 1)];
  // The first one is the big one.
  if (count === 3) return row ? [box(0, 0, x, 1), box(x, 0, 1, y), box(x, y, 1, 1)] : [box(0, 0, 1, y), box(0, y, x, 1), box(x, y, 1, 1)];
  return [box(0, 0, x, y), box(x, 0, 1, y), box(0, y, x, 1), box(x, y, 1, 1)];
}

/** The lines that can be dragged. They have no width or no height of their own. */
export function lines(count: number, split: Split): Line[] {
  const { direction, x, y } = split, row = direction === "row";
  if (count < 2) return [];
  const upright = (top: number): Line => ({ axis: "x", box: box(x, top, x, 1) });
  const flat = (left: number): Line => ({ axis: "y", box: box(left, y, 1, y) });
  if (count === 2) return [row ? upright(0) : flat(0)];
  if (count === 3) return row ? [upright(0), flat(x)] : [upright(y), flat(0)];
  return [upright(0), flat(0)];
}

const percent = (part: number): string => `${Math.round(part * 1e5) / 1e3}%`;
export const cover = ({ left, top, width, height }: Box) => ({ left: percent(left), top: percent(top), width: percent(width), height: percent(height) });

export type Side = "left" | "right" | "up" | "down";
/** The box next to `from` on that side, the one that lies most in line with it. */
export function neighbour(all: Box[], from: number, side: Side): number | undefined {
  const own = all[from];
  if (!own) return undefined;
  const flat = side === "left" || side === "right";
  const start = (item: Box) => (flat ? item.left : item.top), end = (item: Box) => start(item) + (flat ? item.width : item.height);
  const low = (item: Box) => (flat ? item.top : item.left), high = (item: Box) => low(item) + (flat ? item.height : item.width);
  let best: number | undefined, most = 0;
  all.forEach((item, at) => {
    const touches = side === "right" || side === "down" ? Math.abs(start(item) - end(own)) < 0.001 : Math.abs(end(item) - start(own)) < 0.001;
    const shared = Math.min(high(item), high(own)) - Math.max(low(item), low(own));
    if (at !== from && touches && shared > most + 0.001) { best = at; most = shared; }
  });
  return best;
}

/** Which half of a box a dragged tab would take, by where the pointer is in it (0 to 1). */
export function half(x: number, y: number): Side {
  const near: [Side, number][] = [["left", x], ["right", 1 - x], ["up", y], ["down", 1 - y]];
  return near.sort((a, b) => a[1] - b[1])[0]![0];
}
