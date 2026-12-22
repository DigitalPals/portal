/** A plain copy without `undefined` fields. Also accepts objects read from a store. */
export const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Same JSON value: key order is ignored and `undefined` counts as absent. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  const keys = Object.keys(left).filter((key) => left[key] !== undefined);
  return keys.length === Object.keys(right).filter((key) => right[key] !== undefined).length
    && keys.every((key) => same(left[key], right[key]));
}

/** Carry over only what differs between `base` and `next`, so fields changed elsewhere meanwhile stay. */
export function applyChanges<T extends object>(target: T, base: Partial<T>, next: T): void {
  for (const key of new Set([...Object.keys(base), ...Object.keys(next)]) as Set<keyof T>) {
    if (same(base[key], next[key])) continue;
    if (next[key] === undefined) delete target[key];
    else target[key] = plain(next[key]);
  }
}
