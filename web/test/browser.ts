// Just enough of a browser for modules that touch these at import time or on start.
import { vi } from "vitest";

export function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    key: (at) => [...data.keys()][at] ?? null,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
    clear: () => data.clear(),
  };
}

export const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
export const windowEvents = new EventTarget();

export function installBrowser(): void {
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("sessionStorage", memoryStorage());
  vi.stubGlobal("document", page);
  vi.stubGlobal("location", new URL("http://portal.test/"));
  vi.stubGlobal("history", { replaceState() {}, pushState() {} });
  vi.stubGlobal("matchMedia", (query: string) => Object.assign(new EventTarget(), { media: query, matches: query.includes("min-width") }));
  vi.stubGlobal("addEventListener", windowEvents.addEventListener.bind(windowEvents));
  vi.stubGlobal("removeEventListener", windowEvents.removeEventListener.bind(windowEvents));
}
installBrowser();
