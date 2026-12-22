// Ranking for the host filter and the command palette.

export type Range = [start: number, end: number];
export interface Match { score: number; ranges: Range[] }

const isWord = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}]/u.test(char);

/** One lower-case word against one text. 100 is the whole text, 0 to 30 letters that are only in order. */
function matchWord(word: string, text: string, fuzzy: boolean): Match | undefined {
  const lower = text.toLowerCase();
  const first = lower.indexOf(word);
  if (first === 0) return { score: lower.length === word.length ? 100 : 90, ranges: [[0, word.length]] };
  if (first > 0) {
    for (let at = first; at > 0; at = lower.indexOf(word, at + 1)) {
      if (!isWord(lower[at - 1])) return { score: 75, ranges: [[at, at + word.length]] };
    }
    return { score: 50, ranges: [[first, first + word.length]] };
  }
  if (!fuzzy || word.length < 2) return undefined;
  // Letters in order: the first one starts a word, later ones prefer to follow on
  // or to start a word ("pgp" finds "postgres-primary", "nsh" does not find "john@shop").
  let start = -1;
  while ((start = lower.indexOf(word[0]!, start + 1)) >= 0) {
    if (isWord(lower[start - 1])) continue;
    const ranges: Range[] = [[start, start + 1]];
    let good = 1;
    let at = start;
    for (let i = 1; i < word.length; i++) {
      let next = lower[at + 1] === word[i] ? at + 1 : -1;
      for (let seek = at + 1; next < 0 && (seek = lower.indexOf(word[i]!, seek)) >= 0; seek++) if (!isWord(lower[seek - 1])) next = seek;
      if (next >= 0) good++;
      else next = lower.indexOf(word[i]!, at + 1);
      if (next < 0) { at = -1; break; }
      const last = ranges.at(-1)!;
      if (last[1] === next) last[1]++;
      else ranges.push([next, next + 1]);
      at = next;
    }
    if (at >= 0 && good * 2 > word.length) return { score: (30 * good) / word.length, ranges };
  }
  return undefined;
}

export const words = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(Boolean);

export interface Field { text: string | undefined; /** Highest first; 1 for the title. */ weight: number }
export interface Ranked { score: number; /** Matched letters, one list per field. */ ranges: Range[][] }

/**
 * Every word has to match some field; each counts in the field where it scores
 * best. Shorter titles win a tie. Only `fuzzy` accepts loose letters.
 */
export function rank(query: string[], fields: Field[], fuzzy = false): Ranked | undefined {
  const ranges: Range[][] = fields.map(() => []);
  let total = 0;
  for (const word of query) {
    let best: Match | undefined;
    let where = 0;
    for (let i = 0; i < fields.length; i++) {
      const { text, weight } = fields[i]!;
      const found = text ? matchWord(word, text, fuzzy) : undefined;
      if (found && (!best || found.score * weight > best.score)) { best = { ...found, score: found.score * weight }; where = i; }
    }
    if (!best) return undefined;
    total += best.score;
    ranges[where]!.push(...best.ranges);
  }
  return { score: total / Math.max(1, query.length) - Math.min(4, (fields[0]?.text?.length ?? 0) / 16), ranges };
}

/** Cut a text into plain and matched pieces. */
export function pieces(text: string, ranges: Range[]): { text: string; hit: boolean }[] {
  const out: { text: string; hit: boolean }[] = [];
  let at = 0;
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (end <= at) continue;
    if (start > at) out.push({ text: text.slice(at, start), hit: false });
    out.push({ text: text.slice(Math.max(at, start), end), hit: true });
    at = end;
  }
  if (at < text.length) out.push({ text: text.slice(at), hit: false });
  return out;
}
