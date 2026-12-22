import { createHash, createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fromBase64, toBase64, utf8, type Bytes } from "../src/vault/bytes";
import { decrypt, encrypt } from "../src/vault/cipher";
import { cleanPrivateKey, keyDetails } from "../src/vault/openssh";
import { newSecret, seal, secretId, unseal } from "../src/vault/passkey";
import { wrapSecret } from "../src/vault/wrap";
import { FakePasskey } from "./passkey";
// @ts-expect-error plain JavaScript, shared with the mock Hub
import { openSecret } from "../dev/open-secret.mjs";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../../hub/contracts/portal-hub/v2/fixtures/${name}.json`, import.meta.url), "utf8"));
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

describe("the desktop's format", () => {
  for (const name of ["vault-key-desktop", "vault-key-web"]) {
    it(`decrypts ${name}`, async () => {
      const { vault_secret, private_key_sha256, key } = fixture(name);
      const privateKey = text(await decrypt(key.encryption, utf8(vault_secret)));
      expect(sha256(privateKey)).toBe(private_key_sha256);
      expect(cleanPrivateKey(privateKey)).toBe(privateKey);
      // Written by Rust in the first fixture, so this also checks our reading of the key file.
      expect(await keyDetails(privateKey)).toEqual({ public_key: key.public_key, fingerprint: key.fingerprint, algorithm: key.algorithm });
    });
  }

  it("wraps the secret for another device like the desktop does", async () => {
    const { vault_secret, private_key_jwk, public_key_der_base64, encrypted_secret_base64 } = fixture("vault-enrollment-secret-desktop");
    const device = createPrivateKey({ key: private_key_jwk, format: "jwk" });
    expect(openSecret(device, encrypted_secret_base64)).toBe(vault_secret);
    const wrapped = await wrapSecret(public_key_der_base64, utf8(vault_secret));
    expect(fromBase64(wrapped)).toHaveLength(384);
    expect(openSecret(device, wrapped)).toBe(vault_secret);
  });

  it("writes the same fields and parameters", async () => {
    const written = await encrypt(utf8("key"), utf8("secret"));
    const { key } = fixture("vault-key-desktop");
    expect(Object.keys(written).sort()).toEqual(Object.keys(key.encryption).sort());
    expect(written).toMatchObject({ kdf: key.encryption.kdf, cipher: key.encryption.cipher });
    expect(fromBase64(written.salt_base64)).toHaveLength(16);
    expect(fromBase64(written.nonce_base64)).toHaveLength(24);
    expect(text(await decrypt(written, utf8("secret")))).toBe("key");
  });
});

describe("wrapping", () => {
  it("refuses a damaged key and a weak key", async () => {
    await expect(wrapSecret("AAAA", utf8("x"))).rejects.toThrow(/cannot be used/);
    const small = await crypto.subtle.generateKey({ name: "RSA-OAEP", hash: "SHA-256", modulusLength: 1024, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["encrypt", "decrypt"]);
    const publicKey = toBase64(new Uint8Array(await crypto.subtle.exportKey("spki", small.publicKey)));
    await expect(wrapSecret(publicKey, utf8("x"))).rejects.toThrow(/too short/);
  });
});

describe("sealing with a passkey", () => {
  const phone = new FakePasskey("cGhvbmU");
  it("opens with the same passkey only", async () => {
    const key = await phone.key(), again = await phone.key();
    expect(key).toMatchObject({ credential: "cGhvbmU", key: { extractable: false } });
    const sealed = await seal(key, utf8("a secret"));
    expect(text(await unseal(again, sealed))).toBe("a secret");
    expect(await seal(key, utf8("a secret"))).not.toBe(sealed);
    await expect(unseal(await new FakePasskey("cGhvbmU").key(), sealed)).rejects.toThrow();
    const damaged = fromBase64(sealed);
    damaged[20]! ^= 1;
    await expect(unseal(key, toBase64(damaged))).rejects.toThrow();
  });
  it("makes secrets like the desktop's, and an ID that tells them apart", async () => {
    const [one, two] = [newSecret(), newSecret()];
    expect(fromBase64(text(one))).toHaveLength(32);
    expect(text(one)).not.toBe(text(two));
    expect(await secretId(one)).toBe(await secretId(one.slice()));
    expect(await secretId(one)).not.toBe(await secretId(two));
    expect(fromBase64(await secretId(one))).toHaveLength(15);
  });
});

describe("a vault entry that cannot be used", () => {
  const { key: { encryption }, vault_secret } = fixture("vault-key-desktop");
  const secret = utf8(vault_secret);
  it("says when the secret is wrong", async () => {
    await expect(decrypt(encryption, utf8("other"))).rejects.toThrow("Your passkey can't open this key");
  });
  it.each([
    [{ memory_kib: 4 * 1024 * 1024 }], [{ memory_kib: 1.5 }], [{ memory_kib: "65536" }], [{ iterations: 1000 }], [{ iterations: 0 }],
    [{ parallelism: 64 }], [{ algorithm: "Argon2i" }],
  ])("refuses the parameters %j without running them", async (patch) => {
    const begin = performance.now();
    await expect(decrypt({ ...encryption, kdf: { ...encryption.kdf, ...patch } } as never, secret)).rejects.toThrow(/does not support/);
    expect(performance.now() - begin).toBeLessThan(20);
  });
  it.each([
    [{ nonce_base64: "AAAA" }], [{ salt_base64: "!" }], [{ salt_base64: "" }], [{ ciphertext_base64: "AAAA" }], [{ ciphertext_base64: undefined }], [{ kdf: undefined }], [{ cipher: undefined }],
    [{ ciphertext_base64: "A".repeat(2_000_000) }],
  ])("refuses damaged data %#", async (patch) => {
    await expect(decrypt({ ...encryption, ...patch }, secret)).rejects.toThrow(/damaged/);
  });
});

describe("private key files", () => {
  const body = (blob: Bytes, keys = 1, cipher = "none") => {
    const field = (value: string | Uint8Array) => {
      const bytes = typeof value === "string" ? Buffer.from(value) : Buffer.from(value);
      const size = Buffer.alloc(4);
      size.writeUInt32BE(bytes.length);
      return Buffer.concat([size, bytes]);
    };
    const count = Buffer.alloc(4);
    count.writeUInt32BE(keys);
    return { field, file: Buffer.concat([Buffer.from("openssh-key-v1\0"), field(cipher), field(cipher === "none" ? "none" : "bcrypt"), field(""), count, field(blob), field("private part")]) };
  };
  const { field } = body(utf8(""));
  const armor = (file: Buffer) => `-----BEGIN OPENSSH PRIVATE KEY-----\n${file.toString("base64").match(/.{1,70}/g)!.join("\n")}\n-----END OPENSSH PRIVATE KEY-----\n`;
  const rsa = new Uint8Array(Buffer.concat([field("ssh-rsa"), field(new Uint8Array([1, 0, 1])), field(new Uint8Array(257))]));

  it("reads the public part of a key with a passphrase", async () => {
    const details = await keyDetails(armor(body(rsa, 1, "aes256-ctr").file));
    expect(details).toEqual({
      algorithm: "ssh-rsa", public_key: `ssh-rsa ${Buffer.from(rsa).toString("base64")}`,
      fingerprint: "SHA256:" + createHash("sha256").update(rsa).digest("base64").replace(/=+$/, ""),
    });
  });
  it("leaves the details out for PEM keys", async () => {
    expect(await keyDetails(cleanPrivateKey("-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----"))).toBeUndefined();
  });
  it("repairs line ends and stray whitespace", () => {
    expect(cleanPrivateKey("\uFEFF\r\n-----BEGIN PRIVATE KEY-----\r\nAAAA\r\n-----END PRIVATE KEY-----"))
      .toBe("-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n");
  });
  it("refuses broken files", async () => {
    const file = body(rsa).file;
    await expect(keyDetails(armor(file.subarray(0, 60)))).rejects.toThrow(/damaged/);
    await expect(keyDetails(armor(Buffer.from("something else entirely")))).rejects.toThrow(/damaged/);
    await expect(keyDetails(armor(body(rsa, 2).file))).rejects.toThrow(/more than one key/);
  });
  it.each([
    ["", /Paste a private key/],
    ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA john@laptop", /public key/],
    ["ecdsa-sha2-nistp256 AAAAE2VjZHNh x", /public key/],
    ["---- BEGIN SSH2 PUBLIC KEY ----\nAAAA", /public key/],
    ["-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----", /public key/],
    ["PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none", /PuTTYgen/],
    ["-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----", /not a private key/],
    ["-----BEGIN DSA PRIVATE KEY-----\nAAAA\n-----END DSA PRIVATE KEY-----", /not supported/],
    ["-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA", /incomplete/],
    ["hello", /not a private key/],
  ])("explains what is wrong with %j", (input, message) => {
    expect(() => cleanPrivateKey(input)).toThrow(message);
  });
});
