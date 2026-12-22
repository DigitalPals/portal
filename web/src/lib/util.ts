/** RFC 3339 like the desktop writes it: no fraction when it is zero. */
export const now = (): string => new Date().toISOString().replace(".000Z", "Z");

export const errorText = (error: unknown): string =>
  error instanceof DOMException && error.name === "NotAllowedError"
    ? "The passkey request was cancelled or timed out."
    : error instanceof Error ? error.message : String(error);

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto", style: "narrow" });
const units: [Intl.RelativeTimeFormatUnit, number][] = [["day", 86400], ["hour", 3600], ["minute", 60]];
/** "2h ago". Pass `at` (a ticking signal) when the text must stay current. */
export function ago(date: string | null | undefined, at = Date.now()): string {
  if (!date) return "never";
  const seconds = (new Date(date).getTime() - at) / 1000;
  for (const [unit, size] of units) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return "just now";
}

export const isMac = /mac|iphone|ipad/i.test(navigator.platform);
export const address = (target: { username: string; hostname: string; port: number }): string =>
  `${target.username ? target.username + "@" : ""}${target.hostname}${target.port === 22 ? "" : ":" + target.port}`;

export const readStorage = <T>(storage: Storage, key: string, fallback: T): T => {
  try {
    const text = storage.getItem(key);
    return text === null ? fallback : (JSON.parse(text) as T);
  } catch {
    return fallback;
  }
};
export const writeStorage = (storage: Storage, key: string, value: unknown): void => {
  try { storage.setItem(key, JSON.stringify(value)); } catch { /* private mode or full: keep going without it */ }
};
