import { api } from "../api/http";
import type { Host, VaultEnrollment, VaultKey } from "../api/types";
import { plain } from "../data/patch";
import { edit, sync } from "../data/sync";
import { now } from "../lib/util";
import { utf8 } from "./bytes";
import { encryptInWorker } from "./client";
import { cleanPrivateKey, keyDetails } from "./openssh";
import { currentSecret, ENROLLMENTS, forgetVaultAccess, replaceDevice } from "./vault";
import { wrapSecret } from "./wrap";

// What the vault page and its dialogs change: keys and the access of other devices.
// Apart from vault.ts, because the first load does not need it.

/** `reviewed` is the request as the owner saw it: only the key behind the code on the screen gets the secret. */
export async function approveDevice(reviewed: Pick<VaultEnrollment, "id" | "public_key_der_base64">): Promise<void> {
  currentSecret();
  // Read again: the list can be old, and only a waiting request may get the secret.
  const { id } = reviewed;
  const enrollment = await api<VaultEnrollment>("GET", `${ENROLLMENTS}/${id}`);
  replaceDevice(enrollment);
  if (enrollment.public_key_der_base64 !== reviewed.public_key_der_base64) throw new Error("The code of this request changed while you looked at it. Someone may have tampered with it: refuse it, and ask again on that device.");
  if (enrollment.status !== "pending") throw new Error(`This request is already ${enrollment.status}.`);
  if (enrollment.public_key_algorithm !== "RSA-OAEP-SHA256") throw new Error("This device asks for access in a way this version does not support.");
  const encrypted = await wrapSecret(reviewed.public_key_der_base64, currentSecret());
  replaceDevice(await api<VaultEnrollment>("POST", `${ENROLLMENTS}/${id}/approve`, { encrypted_secret_base64: encrypted }));
}

/** Turn down an approval that opens only a part of the vault. */
export const refuseVaultAccess = (): Promise<void> => forgetVaultAccess(
  "You refused the access, and it was revoked. If you did not approve this browser yourself, someone else may use your Hub: reset your passkey in Portal desktop.");

/** An empty vault cannot show that this browser has the right secret, and the first key would be encrypted with a wrong one. */
export const FIRST_KEY = "The first key is added in Portal on your computer. After that you can add keys here too.";

/** Encrypt a private key and add it to the vault. The errors say what is wrong with the key. */
export async function addVaultKey(name: string, privateKey: string): Promise<void> {
  if (!sync.services.vault.payload.keys.length) throw new Error(FIRST_KEY);
  currentSecret();
  const title = name.trim();
  if (!title) throw new Error("Enter a name.");
  const text = cleanPrivateKey(privateKey);
  const details = await keyDetails(text);
  const twin = details && sync.services.vault.payload.keys.find((key) => key.fingerprint === details.fingerprint);
  if (twin) throw new Error(`This key is already in the vault as ${twin.name}.`);
  const encryption = await encryptInWorker(utf8(text), currentSecret);
  const at = now();
  const key: VaultKey = { id: crypto.randomUUID(), name: title, ...details, created_at: at, updated_at: at, encryption };
  await edit("vault", ({ keys }) => { if (!keys.some((item) => item.id === key.id)) keys.push(plain(key)); });
}

export async function renameVaultKey(id: string, name: string): Promise<void> {
  const title = name.trim();
  if (!title) throw new Error("Enter a name.");
  const at = now();
  await edit("vault", ({ keys }) => {
    const key = keys.find((item) => item.id === id);
    if (key && key.name !== title) Object.assign(key, { name: title, updated_at: at });
  });
}

/** Hosts that use the key keep their setting; see `hostsUsingKey`. */
export async function deleteVaultKey(id: string): Promise<void> {
  await edit("vault", (draft) => { draft.keys = draft.keys.filter((key) => key.id !== id); });
}

export const hostsUsingKey = (id: string): Host[] =>
  sync.services.hosts.payload.hosts.filter((host) => host.auth.type === "public_key" && host.auth.vault_key_id === id);

/** For example "Firefox on Linux". */
export function defaultDeviceName(agent = navigator.userAgent, touchPoints = navigator.maxTouchPoints ?? 0): string {
  const find = (list: [RegExp, string][], fallback: string) => list.find(([pattern]) => pattern.test(agent))?.[1] ?? fallback;
  const browser = find([
    [/Edg(e|A|iOS)?\//, "Edge"], [/OPR\/|Opera/, "Opera"], [/Vivaldi\//, "Vivaldi"], [/SamsungBrowser\//, "Samsung Internet"],
    [/Firefox\/|FxiOS\//, "Firefox"], [/Chrome\/|Chromium\/|CriOS\//, "Chrome"], [/Safari\//, "Safari"],
  ], "Browser");
  const system = find([
    [/Android/, "Android"], [/iPhone/, "iPhone"], [/iPad/, "iPad"], [/CrOS/, "ChromeOS"], [/Windows/, "Windows"],
    // An iPad says it is a Mac, but a Mac has no touch screen.
    [/Macintosh|Mac OS X/, touchPoints > 1 ? "iPad" : "Mac"], [/Linux/, "Linux"],
  ], "");
  return system ? `${browser} on ${system}` : browser;
}
