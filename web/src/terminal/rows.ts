import type { IBufferCellPosition, Terminal } from "@xterm/xterm";

/** Rows looked at above and below the pointer for something that wraps. */
const WRAP = 8;

/** The text around a row, with everything that wraps, and the cell of each of its characters. */
export function rowsAround(term: Terminal, y: number): { text: string; cells: IBufferCellPosition[] } {
  const buffer = term.buffer.active;
  let first = y - 1, last = y - 1;
  while (first > 0 && y - 1 - first < WRAP && buffer.getLine(first)?.isWrapped) first--;
  while (last - (y - 1) < WRAP && buffer.getLine(last + 1)?.isWrapped) last++;
  // One entry per UTF-16 unit, so wide characters before a link do not shift it.
  let text = "";
  const cells: IBufferCellPosition[] = [];
  for (let row = first; row <= last; row++) {
    const line = buffer.getLine(row);
    for (let x = 0; line && x < line.length; x++) {
      const cell = line.getCell(x)!;
      if (cell.getWidth() === 0) continue;
      const chars = cell.getChars() || " ";
      text += chars;
      for (let at = 0; at < chars.length; at++) cells.push({ x: x + 1, y: row + 1 });
    }
  }
  return { text, cells };
}
