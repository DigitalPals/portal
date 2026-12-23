import { createEffect, createMemo, createRoot, createSignal } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { readStorage, writeStorage } from "../lib/util";
import { textOn, themeById, themeFor } from "../lib/themes";

// Appearance belongs to this browser.

export interface Prefs {
  theme?: string;
  /** Light or dark when this device is. The chosen theme is for the dark then. */
  followDevice?: boolean;
  fontSize?: number;
  /** 1 is the normal speed. */
  scrollSpeed?: number;
  cursorBlink: boolean;
  copyOnSelect: boolean;
  /** Terminal text also goes into the page as text. Costs speed. */
  screenReader: boolean;
  sidebar: { pages: boolean; terminal: boolean };
  /** On a phone: all rows of extra keys, not only the first. */
  moreKeys?: boolean;
}

const KEY = "portal.prefs";
const defaults: Prefs = { cursorBlink: true, copyOnSelect: false, screenReader: false, sidebar: { pages: true, terminal: false } };
const stored = () => readStorage<Partial<Prefs>>(localStorage, KEY, {});
const [prefs, setPrefs] = createStore<Prefs>({ ...defaults, ...stored() });
export { prefs };

export function setPref<K extends keyof Prefs>(key: K, value: Prefs[K]): void {
  setPrefs(key as never, value as never);
  // Another browser tab can have changed something else in the meantime.
  writeStorage(localStorage, KEY, { ...stored(), [key]: value });
}
addEventListener("storage", (event) => { if (event.key === KEY) setPrefs(reconcile({ ...defaults, ...stored() })); });

export const FONT_SIZE = { min: 6, max: 20, fallback: 14 };

const dark = matchMedia("(prefers-color-scheme: dark)");
const [isDark, setDark] = createSignal(dark.matches);
dark.addEventListener("change", () => setDark(dark.matches));

export const { theme, fontSize, scrollSpeed } = createRoot(() => {
  const theme = createMemo(() => (prefs.followDevice ? themeFor(prefs.theme, isDark()) : themeById(prefs.theme)));
  const fontSize = createMemo(() => prefs.fontSize ?? FONT_SIZE.fallback);
  const scrollSpeed = createMemo(() => prefs.scrollSpeed ?? 1);
  createEffect(() => {
    const t = theme();
    const root = document.documentElement;
    const vars: Record<string, string> = {
      frame: t.frame, panel: t.panel, surface: t.surface, hover: t.hover, selected: t.selected, border: t.border,
      accent: t.accent, ring: t.ring, "on-accent": textOn(t.accent), text: t.text, "text-2": t.text2, "text-3": t.text3,
      term: t.bg, "term-fg": t.fg,
      ok: t.dark ? "#4ade80" : "#2a7320", warn: t.dark ? "#fbbf24" : "#8a5000", danger: t.dark ? "#ff7b84" : "#b80d32",
    };
    for (const name in vars) root.style.setProperty("--" + name, vars[name]!);
    root.style.colorScheme = t.dark ? "dark" : "light";
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t.frame);
  });
  return { theme, fontSize, scrollSpeed };
});
