import { page, windowEvents } from "./browser";
import { beforeEach, expect, it, vi } from "vitest";

const KEY = "portal.prefs";
const saved = () => JSON.parse(localStorage.getItem(KEY) ?? "{}");
/** What another tab of this browser does. */
const elsewhere = (value: object) => {
  localStorage.setItem(KEY, JSON.stringify(value));
  windowEvents.dispatchEvent(Object.assign(new Event("storage"), { key: KEY }));
};
let prefs: typeof import("../src/data/prefs");

beforeEach(async () => {
  Object.assign(page, { documentElement: { style: { setProperty() {} } }, querySelector: () => null });
  localStorage.clear();
  vi.resetModules();
  prefs = await import("../src/data/prefs");
});

it("saves only what was changed here", () => {
  prefs.setPref("copyOnSelect", true);
  expect(saved()).toEqual({ copyOnSelect: true });
});

it("keeps what another tab changed, also when it said nothing", () => {
  localStorage.setItem(KEY, JSON.stringify({ fontSize: 18 }));
  prefs.setPref("cursorBlink", false);
  expect(saved()).toEqual({ fontSize: 18, cursorBlink: false });
});

it("follows another tab", () => {
  prefs.setPref("fontSize", 18);
  elsewhere({ theme: "catppuccin-latte", screenReader: true });
  expect(prefs.prefs).toMatchObject({ theme: "catppuccin-latte", screenReader: true, cursorBlink: true });
  expect(prefs.prefs.fontSize).toBeUndefined();
});
