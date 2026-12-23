import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// public/sw.js in a pretend service worker.
const code = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const ONE = "00000000-0000-4000-8000-000000000001", TWO = "00000000-0000-4000-8000-000000000002";

interface FakePage { url: string; focused: boolean; visibilityState: string; answer?: boolean; asked: unknown[]; went: string[] }
const browser = { pages: [] as (FakePage & object)[], shown: [] as any[], opened: [] as string[], badge: -1, endpoint: "https://fcm.googleapis.com/x" as string | null, resubscribed: [] as unknown[] };
const listeners = new Map<string, (event: any) => void>();
const page = (path: string, state: Partial<FakePage> = {}) => {
  const self = { url: `https://portal.test${path}`, focused: false, visibilityState: "hidden", asked: [] as unknown[], went: [] as string[], ...state };
  return Object.assign(self, {
    postMessage(message: unknown, ports?: MessagePort[]) { self.asked.push(message); if (self.answer !== undefined) ports?.[0]?.postMessage(self.answer); },
    focus: async () => { self.focused = true; },
    navigate: async (to: string) => { self.went.push(to); },
  });
};
const scope = {
  addEventListener: (type: string, run: (event: any) => void) => listeners.set(type, run),
  skipWaiting: vi.fn(async () => {}),
  navigator: { setAppBadge: async (count: number) => { browser.badge = count; } },
  clients: { claim: vi.fn(async () => {}), matchAll: async () => browser.pages, openWindow: async (path: string) => { browser.opened.push(path); } },
  registration: {
    pushManager: { getSubscription: async () => browser.endpoint && { endpoint: browser.endpoint }, subscribe: async (options: unknown) => { browser.resubscribed.push(options); } },
    getNotifications: async () => browser.shown,
    showNotification: async (title: string, options: any) => {
      browser.shown = browser.shown.filter((alert) => alert.tag !== options.tag);
      const alert = { title, ...options, close: () => { browser.shown = browser.shown.filter((item) => item !== alert); } };
      browser.shown.push(alert);
    },
  },
};
new Function("self", code)(scope);
/** Runs a handler until everything it waits for is done. */
async function fire(type: string, event: object = {}): Promise<void> {
  const work: Promise<unknown>[] = [];
  listeners.get(type)!({ ...event, waitUntil: (promise: Promise<unknown>) => work.push(promise) });
  await Promise.all(work);
}
const push = (message: object | string) => fire("push", { data: { json: () => (typeof message === "string" ? JSON.parse(message) : message) } });
const click = (alert: any) => fire("notificationclick", { notification: alert });
const alert = (session: string, waiting = [session]) => ({ session, title: "web-1", body: "Claude Code needs permission", waiting });
beforeEach(() => Object.assign(browser, { pages: [], shown: [], opened: [], badge: -1, endpoint: "https://fcm.googleapis.com/x", resubscribed: [] }));

it("does nothing but alerts, so it can never bring back an old Portal", () => {
  expect([...listeners.keys()].sort()).toEqual(["activate", "install", "notificationclick", "push", "pushsubscriptionchange"]);
  expect(code).not.toMatch(/\bcaches\b|\bfetch\s*\(|importScripts|indexedDB/);
});

describe("an alert", () => {
  it("shows the terminal and what it wants", async () => {
    await push(alert(ONE));
    expect(browser.shown).toMatchObject([{ title: "web-1", body: "Claude Code needs permission", tag: ONE, renotify: true, data: { session: ONE } }]);
    expect(browser.badge).toBe(1);
  });

  it("replaces the older one of the same terminal and takes away what is over", async () => {
    await push(alert(ONE));
    await push(alert(TWO, [ONE, TWO]));
    await push({ ...alert(ONE, [ONE, TWO]), body: "Claude Code is done" });
    expect(browser.shown.map(({ tag, body }) => [tag, body])).toEqual([[TWO, "Claude Code needs permission"], [ONE, "Claude Code is done"]]);
    expect(browser.badge).toBe(2);
    await push(alert(TWO));
    expect(browser.shown.map(({ tag }) => tag)).toEqual([TWO]);
  });

  it("always shows something, because browsers end alerts that show nothing", async () => {
    await push("{");
    await fire("push", { data: null });
    await push({});
    expect(browser.shown).toMatchObject([{ title: "Portal", body: "A terminal needs you", tag: "portal" }]);
  });

  it("leaves it to Portal when that is in front", async () => {
    const front = page("/", { focused: true, visibilityState: "visible", answer: true });
    browser.pages = [page("/vault"), front];
    await push(alert(ONE));
    expect(browser.shown).toEqual([]);
    expect(front.asked).toEqual([{ type: "alert", session: ONE }]);
    // A test is there to be seen.
    await push({ title: "Portal", body: "Alerts work on this device." });
    expect(browser.shown).toHaveLength(1);
    // Safari counts the times that nothing was shown.
    browser.endpoint = "https://web.push.apple.com/x";
    await push(alert(ONE));
    expect(browser.shown).toHaveLength(2);
  });

  it.each([["signed out", undefined], ["with nobody at the keyboard", false]])("shows itself over a page that is in front but %s", async (_, answer) => {
    browser.pages = [page("/", { focused: true, visibilityState: "visible", answer })];
    await push(alert(ONE));
    expect(browser.shown).toHaveLength(1);
  });
});

describe("a click", () => {
  const shown = async (session = ONE) => { await push(alert(session)); return browser.shown.at(-1); };

  it("opens the terminal in a new window when there is none", async () => {
    await click(await shown());
    expect(browser.opened).toEqual([`/t/${ONE}`]);
    expect(browser.shown).toEqual([]);
  });

  it("goes there in the window that has it, else in the one on screen", async () => {
    const other = page("/", { visibilityState: "visible", answer: true }), own = page(`/t/${ONE}`, { answer: true });
    browser.pages = [page("/vault", { answer: true }), other, own];
    const [first, second] = [await shown(), await shown(TWO)];
    await click(first);
    expect([own.focused, own.asked, own.went]).toEqual([true, [{ type: "open", session: ONE }], []]);
    await click(second);
    expect([other.focused, other.asked]).toEqual([true, [{ type: "open", session: TWO }]]);
    expect(browser.opened).toEqual([]);
  });

  it("loads the address when the page does not answer, for example at the sign-in", async () => {
    const page_ = page("/");
    browser.pages = [page_];
    await click(await shown());
    expect(page_.went).toEqual([`/t/${ONE}`]);
  });
});

it("asks for a new address when the browser drops the old one, and tells Portal", async () => {
  const open = page("/");
  browser.pages = [open];
  await fire("pushsubscriptionchange", { oldSubscription: { options: { userVisibleOnly: true } } });
  expect(browser.resubscribed).toEqual([{ userVisibleOnly: true }]);
  await fire("pushsubscriptionchange", { newSubscription: {} });
  expect(browser.resubscribed).toHaveLength(1);
  expect(open.asked).toEqual([{ type: "renewed" }, { type: "renewed" }]);
});
