import { createSignal } from "solid-js";
import { api } from "../api/http";
import type { VaultEnrollment } from "../api/types";

// Other devices that use the keys, such as Portal Android. They have no passkey of
// their own: they make a key pair and ask, and the owner approves them here.

export const ENROLLMENTS = "/api/vault/enrollments";
const [devices, setDevices] = createSignal<VaultEnrollment[]>([]);
/** Newest first. */
export const vaultDevices = devices;
/** How many devices ask for the keys. Looked up at the start and when the page comes back to the front. */
export const waitingDevices = (): number => devices().filter((item) => item.status === "pending").length;

let generation = 0;
let checked = 0;

export function startDevices(): () => void {
  generation++;
  const look = () => void refreshVaultDevices().catch(() => {});
  const wake = () => { if (document.visibilityState === "visible" && Date.now() - checked > 60_000) look(); };
  look();
  document.addEventListener("visibilitychange", wake);
  return () => {
    generation++;
    document.removeEventListener("visibilitychange", wake);
    setDevices([]);
  };
}

export async function refreshVaultDevices(): Promise<void> {
  const mine = generation;
  const { enrollments } = await api<{ enrollments: VaultEnrollment[] }>("GET", `${ENROLLMENTS}?status=all`);
  if (mine !== generation) return;
  checked = Date.now();
  setDevices(enrollments);
}

export const replaceDevice = (next: VaultEnrollment): void => { setDevices((list) => list.map((item) => (item.id === next.id ? next : item))); };

/** The device keeps what it already decrypted; it cannot get the keys again. */
export async function revokeDevice(id: string): Promise<void> {
  replaceDevice(await api<VaultEnrollment>("POST", `${ENROLLMENTS}/${id}/revoke`));
}
