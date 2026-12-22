// Small text helpers shared by the pages. The first page has no use for those in details.ts.

export const plural = (count: number, one: string, many = one + "s"): string => `${count} ${count === 1 ? one : many}`;

// One collator: localeCompare with options makes a new one for every comparison.
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
export const byName = (a: { name: string }, b: { name: string }): number => collator.compare(a.name, b.name);

/** "21 Dec 2026", in the reader's own order. */
export const day = (date: string): string => new Date(date).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

const CURVES: Record<string, string> = { nistp256: "P-256", nistp384: "P-384", nistp521: "P-521" };
/** "ssh-ed25519" as people say it. */
export function keyType(algorithm: string | undefined): string {
  if (!algorithm) return "Unknown type";
  const name = algorithm.replace(/@openssh\.com$/, "").replace(/^sk-/, "");
  const curve = /nistp\d+/.exec(name)?.[0];
  const label = curve ? `ECDSA ${CURVES[curve] ?? curve}` : /ed25519/.test(name) ? "Ed25519" : /rsa/.test(name) ? "RSA" : name;
  return algorithm.startsWith("sk-") ? `${label} security key` : label;
}

/** Whether a private key needs a passphrase. The text must be a valid key file. */
export function hasPassphrase(key: string): boolean {
  const body = /BEGIN OPENSSH PRIVATE KEY-----([\s\S]*?)-----END/.exec(key)?.[1];
  if (body === undefined) return /BEGIN ENCRYPTED PRIVATE KEY|Proc-Type:.*ENCRYPTED/.test(key);
  // openssh-key-v1, a zero byte, then the cipher name with its length in front.
  const bytes = atob(body.replace(/\s+/g, ""));
  return bytes.slice(19, 19 + bytes.charCodeAt(18)) !== "none";
}
