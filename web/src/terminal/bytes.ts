// Byte helpers for putting a terminal back together after a lost connection. The server's
// log and the live stream are the same bytes, so they can be joined without a gap.

export function concat(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const all = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) { all.set(chunk, at); at += chunk.length; }
  return all;
}

/** Remembers the last bytes shown. Keeps references, so adding a chunk copies nothing. */
export class Tail {
  private chunks: Uint8Array[] = [];
  private size = 0;
  constructor(private readonly limit = 4096) {}
  push(chunk: Uint8Array): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size - this.chunks[0]!.length >= this.limit) this.size -= this.chunks.shift()!.length;
  }
  clear(): void { this.chunks = []; this.size = 0; }
  bytes(): Uint8Array { return concat(this.chunks).slice(-this.limit); }
  /** Where `log` goes on after these bytes, or -1. */
  endIn(log: Uint8Array): number {
    const seen = this.bytes();
    // Short means from the start of the session. A lone prompt, say, would be found again at the end.
    const whole = seen.length > 0 && seen.length < this.limit && seen.every((byte, at) => byte === log[at]);
    return whole ? seen.length : endOf(seen, log);
  }
}

/** Where `log` goes on after `seen`: the index behind its last occurrence, or -1. */
export function endOf(seen: Uint8Array, log: Uint8Array): number {
  if (!seen.length) return -1;
  const last = seen[seen.length - 1]!;
  for (let end = log.lastIndexOf(last); end >= seen.length - 1; end = end ? log.lastIndexOf(last, end - 1) : -1) {
    let back = 1;
    while (back < seen.length && log[end - back] === seen[seen.length - 1 - back]) back++;
    if (back === seen.length) return end + 1;
  }
  return -1;
}

/**
 * Lay `live` against `log` (Knuth-Morris-Pratt). `at`: where the log first contains all of it, or -1.
 * `tail`: the length of the longest start of `live` that the log ends with.
 */
export function align(log: Uint8Array, live: Uint8Array): { at: number; tail: number } {
  const size = Math.min(log.length, live.length);
  if (!size) return { at: live.length ? -1 : 0, tail: 0 };
  const border = new Uint32Array(size);
  for (let at = 1, k = 0; at < size; at++) {
    while (k && live[at] !== live[k]) k = border[k - 1]!;
    if (live[at] === live[k]) k++;
    border[at] = k;
  }
  let first = -1, k = 0;
  for (let at = 0; at < log.length; at++) {
    while (k && (k === size || log[at] !== live[k])) k = border[k - 1]!;
    if (log[at] === live[k]) k++;
    if (k === live.length && first < 0) first = at + 1 - k;
  }
  return { at: first, tail: k };
}

/**
 * How large the terminal must have been that got this output: the furthest places the
 * cursor was sent to, and the longest line. The server does not keep the size.
 */
export function extent(output: Uint8Array): { cols: number; rows: number } {
  let x = 0, cols = 0, rows = 0;
  const FAR = 500; // "as far as it goes", not a place
  for (let at = 0; at < output.length; at++) {
    const byte = output[at]!;
    if (byte === 0x1b) {
      const kind = output[++at];
      if (kind === 0x5d || kind === 0x50 || kind === 0x5f || kind === 0x5e) { // OSC, DCS and the like: until BEL or ESC \
        while (++at < output.length && output[at] !== 7) if (output[at] === 0x1b) { at++; break; }
        continue;
      }
      if (kind !== 0x5b) { if (kind === 0x28 || kind === 0x29) at++; continue; }
      const numbers = [0];
      let plain = true;
      while (++at < output.length && !(output[at]! >= 0x40 && output[at]! <= 0x7e)) {
        const char = output[at]!;
        if (char >= 0x30 && char <= 0x39) numbers[numbers.length - 1] = numbers.at(-1)! * 10 + char - 0x30;
        else if (char === 0x3b) numbers.push(0);
        else plain = false;
      }
      if (!plain) continue;
      const [first, second] = numbers as [number, number?];
      switch (String.fromCharCode(output[at] ?? 0)) {
        case "H": case "f": // to row; column
          x = Math.max(0, (second ?? 1) - 1);
          if (first < FAR) rows = Math.max(rows, first);
          if (x >= FAR) x = 0;
          break;
        case "d": if (first < FAR) rows = Math.max(rows, first); break; // to row
        case "r": if (second && second < FAR) rows = Math.max(rows, second); break; // scroll region
        case "G": case "`": x = first < FAR ? Math.max(0, first - 1) : 0; break; // to column
        case "C": if (first < FAR) x += first || 1; break; // right
        case "D": x = Math.max(0, x - (first || 1)); break; // left
      }
    } else if (byte === 13 || byte === 10) x = 0;
    else if (byte === 8) x = Math.max(0, x - 1);
    else if (byte === 9) x = (x & ~7) + 8;
    else if (byte >= 0x20 && byte < 0x80 || byte >= 0xc0) x++;
    if (x > cols) cols = x;
  }
  return { cols, rows };
}
