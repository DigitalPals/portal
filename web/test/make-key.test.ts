import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { hasPassphrase } from "../src/lib/text";
import { canMakeKeys, keyFile, makeKey } from "../src/vault/makeKey";
import { cleanPrivateKey, keyDetails } from "../src/vault/openssh";

const dir = mkdtempSync(join(tmpdir(), "portal-key-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => { vi.restoreAllMocks(); });

let files = 0;
const save = (text: string): string => { const path = join(dir, `key ${++files}`); writeFileSync(path, text, { mode: 0o600 }); return path; };
const openssh = (...args: string[]): string => execFileSync("ssh-keygen", args, { input: "", stdio: ["pipe", "pipe", "pipe"] }).toString().trim();
const installed = (() => { try { openssh("-F", "nobody", "-f", save("")); return true; } catch (error) { return (error as { status?: number }).status === 1; } })();

it("makes a key that the vault takes like any other", async () => {
  const [one, two] = [await makeKey("john@phone"), await makeKey("john@phone")];
  expect(one).not.toBe(two);
  expect(cleanPrivateKey(one)).toBe(one);
  expect(await keyDetails(one)).toMatchObject({ algorithm: "ssh-ed25519", public_key: expect.stringMatching(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[\w+/]{43}$/) });
  expect(hasPassphrase(one)).toBe(false);
  expect(one.split("\n").every((line) => line.length <= 70)).toBe(true);
});

describe.skipIf(!installed)("a key as OpenSSH reads it", () => {
  it.each(["", "j", "john@pc", "john@phone", "John's phone, blue ✓", "x".repeat(120)])("with the comment %j", async (comment) => {
    const text = await makeKey(comment), path = save(text), details = (await keyDetails(text))!;
    expect(openssh("-y", "-f", path)).toBe(`${details.public_key} ${comment}`.trim());
    const line = openssh("-l", "-f", path);
    expect(line.startsWith(`256 ${details.fingerprint} ${comment}`) && line.endsWith("(ED25519)"), line).toBe(true);
    // Both halves belong together: it signs with the secret one and checks with the public one.
    const letter = save("hello");
    openssh("-Y", "sign", "-n", "test", "-f", path, letter);
    expect(execFileSync("ssh-keygen", ["-Y", "check-novalidate", "-n", "test", "-s", `${letter}.sig`], { input: "hello" }).toString()).toContain(details.fingerprint);
  });

  it("has the same file as ssh-keygen would write, byte for byte", () => {
    // The key of RFC 8032, 7.1, test 1.
    const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));
    const secret = bytes("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"), publicKey = bytes("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
    const ours = keyFile(secret, publicKey, "rfc8032");
    const path = save(ours);
    // Rewrites the file, with another check number.
    openssh("-c", "-C", "rfc8032", "-P", "", "-f", path);
    const raw = (text: string) => Buffer.from(text.replace(/-----[\w ]+-----|\s/g, ""), "base64");
    const [a, b] = [raw(ours), raw(readFileSync(path, "utf8"))];
    const check = a.indexOf(Buffer.from([0, 0, 0, 11, ...Buffer.from("ssh-ed25519")]), 70) - 8;
    for (const file of [a, b]) {
      expect(file.subarray(check, check + 4)).toEqual(file.subarray(check + 4, check + 8));
      file.fill(0, check, check + 8);
    }
    expect(a.equals(b)).toBe(true);
  });
});

it("cannot get a second line into the comment", async () => {
  const text = await makeKey("a\nssh-ed25519 AAAA\r\0b\x1b[2J");
  expect(Buffer.from(text.split("\n").slice(1, -2).join(""), "base64").toString("latin1")).toContain("assh-ed25519 AAAAb[2J");
});

it("leaves no copy of the secret behind that it can wipe", async () => {
  const real = crypto.subtle.exportKey.bind(crypto.subtle), exported: ArrayBuffer[] = [];
  vi.spyOn(crypto.subtle, "exportKey").mockImplementation((async (format: "raw", key: CryptoKey) => {
    const bytes = await real(format, key);
    if (key.type === "private") exported.push(bytes);
    return bytes;
  }) as never);
  await makeKey("john@phone");
  expect(exported).toHaveLength(1);
  expect(new Uint8Array(exported[0]!).every((byte) => byte === 0)).toBe(true);
});

it("knows a browser that can't", async () => {
  expect(await canMakeKeys()).toBe(true);
  vi.spyOn(crypto.subtle, "generateKey").mockRejectedValue(new DOMException("Unrecognized name.", "NotSupportedError"));
  expect(await canMakeKeys()).toBe(false);
  await expect(makeKey("x")).rejects.toThrow();
});

it("does not write a file from a form that it does not know", async () => {
  const real = crypto.subtle.exportKey.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "exportKey").mockImplementation((async (format: "raw", key: CryptoKey) => {
    const bytes = new Uint8Array(await real(format, key));
    if (key.type === "private") bytes[4] = 1;
    return bytes.buffer;
  }) as never);
  await expect(makeKey("x")).rejects.toThrow("in a form that Portal does not know");
});
