import { Terminal, type IBufferCell } from "@xterm/xterm";
import { theme } from "../data/prefs";
import type { PortalTheme } from "../lib/themes";
import { extent } from "./bytes";
import { cellColours } from "./transcript";

// Small pictures of what a session shows now. One hidden xterm.js does them all, one after
// another and in short steps, so that a page full of cards stays smooth.

const FAMILY = '"Portal Mono", ui-monospace, Menlo, Consolas, monospace';
/** Width of a letter in the font, and height of a line, as parts of the font size. */
const ADVANCE = 0.6, LINE = 1.32;
const MARGIN = 10;
/** Parsing this much takes about a millisecond. */
const STEP = 8 * 1024;

let parser: Terminal | undefined;
let queue: Promise<unknown> = Promise.resolve();
const drawn = new WeakMap<HTMLCanvasElement, string>();

/** Draw the last screen of raw terminal output into the canvas, in the colours of the theme. */
export function renderThumbnail(canvas: HTMLCanvasElement, output: Uint8Array): Promise<void> {
  const turn = queue.then(() => render(canvas, output));
  queue = turn.catch(() => {});
  return turn;
}

/** Let input and painting go first. */
const breathe = () => new Promise<void>((resolve) => {
  if (typeof requestIdleCallback === "function") requestIdleCallback(() => resolve(), { timeout: 150 });
  else setTimeout(resolve, 0);
});

async function render(canvas: HTMLCanvasElement, output: Uint8Array): Promise<void> {
  const width = canvas.clientWidth, height = canvas.clientHeight, dpr = devicePixelRatio, colours = theme();
  if (!width || !height) return;
  const key = [fingerprint(output), width, height, dpr, colours.id].join();
  if (drawn.get(canvas) === key) return;

  // The usual 80 columns fill the card. More of them are cut off on the right rather than made unreadable.
  const cell = Math.min(5.4, Math.max(3.9, (width - 2 * MARGIN) / 80)), size = cell / ADVANCE, line = size * LINE;
  const lines = Math.max(1, Math.floor((height - 2 * MARGIN) / line)), columns = Math.floor((width - MARGIN) / cell);

  await breathe();
  const seen = extent(output);
  const term = parser ??= new Terminal({ allowProposedApi: true, scrollback: 200, cols: 80, rows: 24, logLevel: "off" });
  term.reset();
  term.resize(Math.min(240, Math.max(80, seen.cols)), Math.min(100, Math.max(24, seen.rows)));
  for (let at = 0; at < output.length; at += STEP) {
    await new Promise<void>((done) => term.write(output.subarray(at, at + STEP), done));
  }

  const buffer = term.buffer.active, cursor = buffer.baseY + buffer.cursorY;
  // A full-screen program from its top, a shell up to its last line.
  const first = buffer.type === "alternate" || seen.rows > 24 && !buffer.baseY ? buffer.baseY : Math.max(0, lastUsed(term, cursor) - lines + 1);
  const text = Array.from({ length: lines }, (_, row) => buffer.getLine(first + row)?.translateToString(true, 0, columns) ?? "").join("");
  // Symbols are separate files, loaded when something needs them.
  await document.fonts.load(`${size}px "Portal Mono"`, text || "a").catch(() => {});
  await breathe();

  const pixels = { width: Math.round(width * dpr), height: Math.round(height * dpr) };
  if (canvas.width !== pixels.width || canvas.height !== pixels.height) Object.assign(canvas, pixels);
  const context = canvas.getContext("2d")!;
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.fillStyle = colours.bg;
  context.fillRect(0, 0, width, height);
  context.textBaseline = "alphabetic";
  context.textRendering = "geometricPrecision"; // letters may start between pixels
  paint(context, term, { first, lines, columns, cell, line, size, cursor }, colours);
  drawn.set(canvas, key);
}

function lastUsed({ buffer: { active: buffer } }: Terminal, cursor: number): number {
  let row = buffer.length - 1;
  while (row > cursor && !buffer.getLine(row)?.translateToString(true)) row--;
  return row;
}

interface Layout { first: number; lines: number; columns: number; cell: number; line: number; size: number; cursor: number }

function paint(context: CanvasRenderingContext2D, term: Terminal, at: Layout, theme: PortalTheme): void {
  const buffer = term.buffer.active, ansi = theme.ansi.split(" ");
  let cell: IBufferCell | undefined;
  for (let row = 0; row < at.lines; row++) {
    const line = buffer.getLine(at.first + row), top = MARGIN + row * at.line, base = top + at.size * 1.02;
    if (!line) break;
    let run = "", from = 0, look = "", fg: string | undefined, weight = false, faint = false;
    const flush = () => {
      if (run.trim()) {
        context.font = `${weight ? 700 : 400} ${at.size}px ${FAMILY}`;
        context.globalAlpha = faint ? 0.6 : 1;
        context.fillStyle = fg ?? theme.fg;
        context.fillText(run, MARGIN + from * at.cell, base);
        context.globalAlpha = 1;
      }
      run = "";
    };
    for (let x = 0; x < Math.min(at.columns, line.length); x++) {
      cell = line.getCell(x, cell);
      if (!cell || cell.getWidth() === 0) continue;
      const colours = cellColours(cell, theme, ansi), chars = cell.getChars() || " ";
      if (colours.bg) {
        context.fillStyle = colours.bg;
        context.fillRect(MARGIN + x * at.cell, top, at.cell * cell.getWidth() + 0.3, at.line + 0.3);
      }
      const next = `${colours.fg}${cell.isBold()}${cell.isDim()}`;
      // Letters of another font have another width, so each gets its own place.
      const odd = chars > "\u02ff" || chars.length > 1;
      if (next !== look || odd) {
        flush();
        [look, from, fg, weight, faint] = [odd ? "" : next, x, colours.fg, Boolean(cell.isBold()), Boolean(cell.isDim())];
      }
      run += chars;
      if (odd) flush();
    }
    flush();
  }
  const row = at.cursor - at.first, column = buffer.cursorX;
  if (buffer.type === "normal" && row >= 0 && row < at.lines && column < at.columns) {
    context.fillStyle = theme.cursor;
    context.globalAlpha = 0.8;
    context.fillRect(MARGIN + column * at.cell, MARGIN + row * at.line, at.cell, at.line);
    context.globalAlpha = 1;
  }
}

/** Tells one output from another (FNV-1a). */
function fingerprint(bytes: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (let at = 0; at < bytes.length; at++) hash = Math.imul(hash ^ bytes[at]!, 0x01000193);
  return hash >>> 0;
}
