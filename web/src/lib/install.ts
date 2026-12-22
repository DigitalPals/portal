import { createSignal } from "solid-js";

// Chromium offers installation with an event that fires once, soon after loading.
// Kept here so the settings page can use it later.

interface InstallPrompt extends Event { prompt(): Promise<void>; userChoice: Promise<{ outcome: "accepted" | "dismissed" }> }

const [offer, setOffer] = createSignal<InstallPrompt>();
export const canInstall = (): boolean => offer() !== undefined;
export const isInstalled = (): boolean => !matchMedia("(display-mode: browser), (display-mode: fullscreen)").matches;

addEventListener("beforeinstallprompt", (event) => { event.preventDefault(); setOffer(event as InstallPrompt); });
addEventListener("appinstalled", () => setOffer(undefined));

export async function install(): Promise<void> {
  const prompt = offer();
  if (!prompt) return;
  await prompt.prompt();
  // One event is good for one question.
  await prompt.userChoice;
  setOffer(undefined);
}
