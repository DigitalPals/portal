import { describe, expect, it } from "vitest";
import { duration, matches } from "../src/lib/details";
import { hasPassphrase, keyType, plural } from "../src/lib/text";

const openssh = (cipher: string) => {
  const body = btoa(`openssh-key-v1\0\0\0\0${String.fromCharCode(cipher.length)}${cipher}\0\0\0\u0004none`);
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${body}\n-----END OPENSSH PRIVATE KEY-----\n`;
};

describe("text", () => {
  it("counts", () => expect([plural(1, "host"), plural(0, "host"), plural(2, "copy", "copies")]).toEqual(["1 host", "0 hosts", "2 copies"]));

  it("matches every word in any field", () => {
    expect(matches("nginx restart", "Restart", "systemctl restart nginx")).toBe(true);
    expect(matches("  ", "anything")).toBe(true);
    expect(matches("nginx web-3", "Restart nginx", undefined, "web-1")).toBe(false);
  });

  it("shortens how long a session ran", () => {
    const at = (minutes: number) => duration("2026-01-01T00:00:00Z", new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString());
    expect([at(0), at(12), at(120), at(200), at(1500), at(3000)]).toEqual(["less than a minute", "12 min", "2 h", "3 h 20 min", "1 day", "2 days"]);
    expect(duration("2026-01-01T00:00:00Z", "bad")).toBe("less than a minute");
  });

  it("names key types", () => {
    expect(["ssh-ed25519", "ssh-rsa", "rsa-sha2-512", "ecdsa-sha2-nistp256", "sk-ssh-ed25519@openssh.com", undefined].map(keyType))
      .toEqual(["Ed25519", "RSA", "RSA", "ECDSA P-256", "Ed25519 security key", "Unknown type"]);
  });
});

describe("hasPassphrase", () => {
  it("reads it from OpenSSH and PEM keys", () => {
    expect(hasPassphrase(openssh("none"))).toBe(false);
    expect(hasPassphrase(openssh("aes256-ctr"))).toBe(true);
    expect(hasPassphrase("-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----")).toBe(false);
    expect(hasPassphrase("-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n-----END ENCRYPTED PRIVATE KEY-----")).toBe(true);
    expect(hasPassphrase("-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n\nAAAA\n-----END RSA PRIVATE KEY-----")).toBe(true);
  });
});
