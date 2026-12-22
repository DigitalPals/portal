import { Terminal, type IBufferCell } from "@xterm/xterm";
import type { PortalTheme } from "../lib/themes";

// Recorded output as plain styled text: xterm parses it without ever being shown.

export interface Span { text: string; css: string }

const STEPS = [0, 95, 135, 175, 215, 255];
function palette(index: number, ansi: string[]): string {
  if (index < 16) return ansi[index]!;
  if (index > 231) { const level = 8 + (index - 232) * 10; return `rgb(${level} ${level} ${level})`; }
  const at = index - 16;
  return `rgb(${STEPS[Math.floor(at / 36)]} ${STEPS[Math.floor(at / 6) % 6]} ${STEPS[at % 6]})`;
}

/** The colours of a cell; undefined stands for those of the theme. */
export function cellColours(cell: IBufferCell, theme: PortalTheme, ansi: string[]): { fg?: string; bg?: string } {
  const colour = (rgb: boolean, indexed: boolean, value: number) =>
    rgb ? `#${value.toString(16).padStart(6, "0")}` : indexed ? palette(value, ansi) : undefined;
  let fg = colour(cell.isFgRGB(), cell.isFgPalette(), cell.getFgColor());
  let bg = colour(cell.isBgRGB(), cell.isBgPalette(), cell.getBgColor());
  if (cell.isInverse()) [fg, bg] = [bg ?? theme.bg, fg ?? theme.fg];
  return { fg, bg };
}

function style(cell: IBufferCell, theme: PortalTheme, ansi: string[]): string {
  const { fg, bg } = cellColours(cell, theme, ansi);
  return (fg ? `color:${fg};` : "") + (bg ? `background:${bg};` : "") + (cell.isBold() ? "font-weight:700;" : "")
    + (cell.isDim() ? "opacity:.6;" : "") + (cell.isItalic() ? "font-style:italic;" : "") + (cell.isUnderline() ? "text-decoration:underline;" : "");
}

/** The lines a terminal would end up with, without the empty ones around them. */
export async function transcript(output: Uint8Array, theme: PortalTheme): Promise<Span[][]> {
  // Wide on purpose: the page wraps long lines to its own width.
  const terminal = new Terminal({ cols: 200, rows: 50, scrollback: 4000, allowProposedApi: true });
  try {
    await new Promise<void>((done) => terminal.write(output, done));
    const ansi = theme.ansi.split(" ");
    const buffer = terminal.buffer.active;
    const lines: Span[][] = [];
    let cell: IBufferCell | undefined;
    for (let y = 0; y < buffer.length; y++) {
      const line = buffer.getLine(y)!;
      const spans: Span[] = line.isWrapped && lines.length ? lines.pop()! : [];
      const end = line.translateToString(true).length;
      for (let x = 0; x < end; x++) {
        cell = line.getCell(x, cell);
        if (!cell || cell.getWidth() === 0) continue;
        const css = style(cell, theme, ansi), text = cell.getChars() || " ", last = spans.at(-1);
        if (last?.css === css) last.text += text;
        else spans.push({ text, css });
      }
      lines.push(spans);
    }
    while (lines.length && !lines.at(-1)!.length) lines.pop();
    while (lines.length && !lines[0]!.length) lines.shift();
    return lines;
  } finally {
    terminal.dispose();
  }
}
