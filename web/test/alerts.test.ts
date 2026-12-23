import { createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Activity } from "../src/api/types";
import { FakeServer, json } from "./fake-server";
import { page } from "./browser";

const PUBLIC_KEY = "BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs";
const EVENTS = { attention: true, commands: true, bell: false };

/** A browser with a push service. */
class FakePush {
  static current: FakePush | null = null;
  static made = 0;
  static error: Error | undefined;
  readonly endpoint = `https://fcm.googleapis.com/fcm/send/${++FakePush.made}`;
  constructor(readonly options: { applicationServerKey: ArrayBuffer }) {}
  toJSON = () => ({ endpoint: this.endpoint, keys: { p256dh: "key", auth: "auth" } });
  unsubscribe = async () => { FakePush.current = null; return true; };
}
interface Shown { data: { session?: string }; closed: boolean; close(): void }
const browser = { permission: "default" as NotificationPermission, answer: "granted" as NotificationPermission, badge: 0, shown: [] as Shown[] };
const registration = {
  pushManager: {
    getSubscription: async () => FakePush.current,
    subscribe: async ({ applicationServerKey }: { applicationServerKey: Uint8Array }) => {
      if (FakePush.error) throw FakePush.error;
      return (FakePush.current = new FakePush({ applicationServerKey: applicationServerKey.slice().buffer as ArrayBuffer }));
    },
  },
  getNotifications: async () => browser.shown.filter((alert) => !alert.closed),
};
const serviceWorker = Object.assign(new EventTarget(), {
  register: vi.fn(async () => {}),
  startMessages() {},
  ready: Promise.resolve(registration),
  getRegistration: async () => registration,
});
const FakeNotification = { get permission() { return browser.permission; }, requestPermission: async () => (browser.permission = browser.answer) };
vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/149.0.0.0 Safari/537.36", platform: "Linux", maxTouchPoints: 0, serviceWorker, setAppBadge: async (count: number) => { browser.badge = count; } });
vi.stubGlobal("Notification", FakeNotification);
vi.stubGlobal("window", { PushManager: class {}, Notification: FakeNotification });

const state = vi.hoisted(() => ({ toasts: [] as { text: string; action?: { label: string; run(): void } }[], went: [] as unknown[] }));
vi.mock("../src/ui/toast", () => ({
  toast: (text: string, options: { action?: { label: string; run(): void } } = {}) => { state.toasts.push({ text, action: options.action }); },
  takeBack: (text: string) => { state.toasts = state.toasts.filter((item) => item.text !== text); },
}));
const [sessions, setSessions] = createStore<{ ready: boolean; list: { session_id: string; active: boolean; target_host: string; activity?: Activity }[] }>({ ready: false, list: [] });
vi.mock("../src/data/sessions", () => ({
  allSessions: sessions,
  activeSessions: () => sessions.list.filter((item) => item.active),
  needing: () => sessions.list.filter((item) => item.active && item.activity?.needs_you),
}));
vi.mock("../src/data/names", () => ({ sessionName: (item: { target_host: string }) => item.target_host }));
const [at, setAt] = createSignal<{ page?: string; tab?: string }>({ page: "hosts" });
vi.mock("../src/lib/router", () => ({ currentPage: () => at().page, currentTab: () => at().tab, go: (to: unknown) => { state.went.push(to); } }));
const [looking, setLooking] = createSignal(true);
vi.mock("../src/lib/attention", () => ({ get looking() { return looking; } }));
const [login, setLogin] = createSignal<{ state: string }>({ state: "signed-in" });
vi.mock("../src/api/session", () => ({ get session() { return login; } }));

const { changeEvents, keepUp, removeDevice, startAlerts, support, turnOff, turnOn, wanted } = await import("../src/data/alerts");

let server: FakeServer;
let signedInAt: string;
let devices: { id: string; name: string; created_at: string; this: boolean; events: typeof EVENTS; endpoint?: string }[];
const mine = () => devices.find((device) => device.this);
beforeEach(() => {
  localStorage.clear();
  Object.assign(browser, { permission: "default", answer: "granted", badge: 0, shown: [] });
  Object.assign(FakePush, { current: null, error: undefined });
  Object.assign(state, { toasts: [], went: [] });
  Object.assign(page, { visibilityState: "visible" });
  setSessions({ ready: false, list: [] });
  setAt({ page: "hosts" });
  setLooking(true);
  setLogin({ state: "signed-in" });
  signedInAt = "2026-12-20T10:00:00.123456789+00:00";
  devices = [{ id: "phone", name: "Chrome on Android", created_at: "2026-12-01T10:00:00+00:00", this: false, events: EVENTS }];
  server = new FakeServer();
  server.other = (method, path, body) => {
    if (path === "/api/alerts") return json({ available: true, public_key: PUBLIC_KEY, signed_in_at: signedInAt, devices });
    if (method === "PUT") {
      if (!mine()) devices.push({ id: "own", name: "Chrome on Linux", created_at: "2026-12-22T10:00:00.5+00:00", this: true, events: EVENTS });
      Object.assign(mine()!, { events: body.events, endpoint: body.subscription.endpoint });
      return json({ device: mine() });
    }
    if (method === "DELETE") {
      const found = devices.some((device) => path.endsWith(`/${device.id}`));
      devices = devices.filter((device) => !path.endsWith(`/${device.id}`));
      return found ? new Response(null, { status: 204 }) : json({ error: "this device gets no alerts" }, 404);
    }
  };
});
const sent = (method: string) => server.requests.filter((request) => request.method === method);
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("alerts to this device", () => {
  it("start after the browser and the owner agree", async () => {
    await turnOn();
    expect(serviceWorker.register).toHaveBeenCalledWith("/sw.js");
    expect(mine()).toMatchObject({ endpoint: FakePush.current!.endpoint, events: EVENTS });
    expect(new Uint8Array(FakePush.current!.options.applicationServerKey)).toHaveLength(65);
    expect(wanted()).toBe(true);
    const { endpoint } = FakePush.current!;
    await changeEvents({ ...EVENTS, bell: true });
    expect(mine()!.events.bell).toBe(true);
    expect(FakePush.current!.endpoint).toBe(endpoint);
  });

  it("say why they stay off", async () => {
    browser.answer = "denied";
    await expect(turnOn()).rejects.toThrow("Your browser blocks alerts from Portal. Click the icon left of the address");
    browser.answer = "default";
    await expect(turnOn()).rejects.toThrow("the browser got no answer");
    browser.answer = "granted";
    FakePush.error = new DOMException("Registration failed - push service error", "AbortError");
    await expect(turnOn()).rejects.toThrow("can't reach its push service");
    vi.useFakeTimers();
    FakePush.error = undefined;
    const { subscribe } = registration.pushManager;
    registration.pushManager.subscribe = () => new Promise(() => {});
    const silent = expect(turnOn()).rejects.toThrow("can't reach its push service");
    await vi.advanceTimersByTimeAsync(10_000);
    await silent;
    registration.pushManager.subscribe = subscribe;
    vi.useRealTimers();
    expect(sent("PUT")).toHaveLength(0);
    expect(wanted()).toBe(false);
  });

  it("stop, and the browser gives its address up", async () => {
    await turnOn();
    await turnOff("own");
    expect(mine()).toBeUndefined();
    expect(FakePush.current).toBeNull();
    expect(wanted()).toBe(false);
    await keepUp();
    expect(mine()).toBeUndefined();
  });

  it("stop for a device that is gone already without complaining", async () => {
    await removeDevice("phone");
    await removeDevice("phone");
    expect(devices).toHaveLength(0);
  });

  it("go on after signing in again", async () => {
    await turnOn({ attention: true, commands: false, bell: true });
    // The server dropped the device with the old sign-in, and the browser gave its address up.
    devices = [];
    FakePush.current = null;
    signedInAt = "2027-02-01T10:00:00+00:00";
    await keepUp();
    expect(mine()).toMatchObject({ endpoint: FakePush.current!.endpoint, events: { attention: true, commands: false, bell: true } });
  });

  it("stay off when the owner stopped them from another browser", async () => {
    await turnOn();
    devices = [];
    await keepUp();
    expect(mine()).toBeUndefined();
    expect(FakePush.current).toBeNull();
    expect(wanted()).toBe(false);
  });

  it("tell the server when the browser moved to another address", async () => {
    await turnOn();
    server.requests = [];
    await keepUp();
    expect(sent("PUT")).toHaveLength(0);
    FakePush.current = new FakePush(FakePush.current!.options);
    await keepUp();
    expect(mine()!.endpoint).toBe(FakePush.current.endpoint);
  });

  it("go on when the browser moved while Portal was closed", async () => {
    await turnOn();
    // The server heard from the push service that the old address is gone.
    devices = [];
    FakePush.current = new FakePush(FakePush.current!.options);
    await keepUp();
    expect(mine()!.endpoint).toBe(FakePush.current.endpoint);
    devices = [];
    FakePush.current = null;
    await keepUp();
    expect(mine()!.endpoint).toBe(FakePush.current!.endpoint);
  });

  it("get a new address for another server key", async () => {
    await turnOn();
    FakePush.current = new FakePush({ applicationServerKey: new Uint8Array(65).buffer });
    const old = FakePush.current;
    await keepUp();
    expect(FakePush.current).not.toBe(old);
    expect(mine()!.endpoint).toBe(FakePush.current!.endpoint);
  });

  it("need the Home Screen on an iPhone", () => {
    expect(support()).toBe("yes");
    vi.stubGlobal("window", {});
    expect(support()).toBe("no");
    const { userAgent } = navigator;
    Object.assign(navigator, { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)" });
    expect(support()).toBe("home-screen");
    Object.assign(navigator, { userAgent });
    vi.stubGlobal("window", { PushManager: class {}, Notification: FakeNotification });
  });
});

describe("messages in Portal", () => {
  let stop: () => void;
  afterEach(() => stop());
  const session = (id: string, activity?: Activity, active = true) => ({ session_id: id, active, target_host: `host-${id}`, activity });
  /** A new one each time, because a store changes what it gets. */
  const ask = (patch: Activity = {}): Activity => ({ state: "blocked", kind: "permission", app: "claude-code", message: "Run cargo test?", needs_you: true, ...patch });
  const start = (...list: ReturnType<typeof session>[]) => { localStorage.setItem("portal.alerts", '{"offered":true}'); setSessions({ ready: true, list }); stop = startAlerts(); };
  const texts = () => state.toasts.map(({ text }) => text);

  it("tell once about a terminal that is not in front", async () => {
    start(session("a", ask()), session("b"));
    // It waited already when Portal was opened. The lists show it.
    expect(texts()).toEqual([]);
    expect(browser.badge).toBe(1);
    setAt({ tab: "c" });
    setSessions("list", 1, "activity", ask());
    expect(texts()).toEqual(["host-b: Claude Code needs permission. Run cargo test?"]);
    expect(browser.badge).toBe(2);
    setSessions("list", 1, "activity", ask({ message: "Run cargo test --all?" }));
    expect(texts()).toHaveLength(1);
    state.toasts[0]!.action!.run();
    expect(state.went).toEqual([{ tab: "b" }]);
    // Somebody looked at it, here or elsewhere.
    setSessions("list", 1, "activity", ask({ needs_you: false }));
    expect(texts()).toEqual([]);
    setSessions("list", 1, "activity", ask());
    expect(texts()).toHaveLength(1);
  });

  it("say it again when it turned into something else", async () => {
    start(session("a"));
    const done: Activity = { state: "done", app: "claude-code", needs_you: true };
    setSessions("list", 0, "activity", { ...done });
    expect(texts()).toEqual(["host-a: Claude Code is done"]);
    // More words about the same are no news, also when the message is gone by then.
    state.toasts = [];
    setSessions("list", 0, "activity", { ...done, message: "All tests pass" });
    expect(texts()).toEqual([]);
    setSessions("list", 0, "activity", { ...done, state: "error", message: "Out of memory" });
    expect(texts()).toEqual(["host-a: Claude Code failed. Out of memory"]);
    setSessions("list", 0, "activity", ask());
    expect(texts()).toEqual(["host-a: Claude Code needs permission. Run cargo test?"]);
  });

  it("keep a long message short", () => {
    start(session("a"));
    setSessions("list", 0, "activity", ask({ state: "done", message: `${"word ".repeat(40)}end` }));
    expect(texts()[0]).toMatch(/^host-a: Claude Code is done\. (word ){10,17}word…$/);
  });

  it("stay away from what is on the screen, and wait for who is away", () => {
    start(session("a"), session("b"));
    setAt({ tab: "a" });
    setSessions("list", 0, "activity", ask());
    setAt({ page: "sessions" });
    setSessions("list", 1, "activity", ask());
    expect(texts()).toEqual([]);
    setSessions("list", 1, "activity", undefined);
    setAt({ page: "vault" });
    setLooking(false);
    setSessions("list", 1, "activity", ask());
    expect(texts()).toEqual([]);
    setLooking(true);
    expect(texts()).toHaveLength(1);
  });

  it("offer alerts once, for the first program that can tell what it does", async () => {
    setSessions({ ready: true, list: [session("a", { window_title: "vim" })] });
    stop = startAlerts();
    expect(texts()).toEqual([]);
    setAt({ page: "settings" });
    setSessions("list", 0, "activity", { state: "working", app: "claude-code" });
    expect(texts()).toEqual([]);
    setAt({ tab: "a" });
    expect(texts()).toEqual(["Portal can alert this device when Claude Code needs you."]);
    state.toasts[0]!.action!.run();
    await vi.waitFor(() => expect(texts()).toEqual(["Alerts are on for this device."]));
    stop();
    await turnOff("own");
    state.toasts = [];
    stop = startAlerts();
    setSessions("list", 0, "activity", { state: "idle", app: "codex" });
    expect(texts()).toEqual([]);
  });

  it("do not offer what the browser forbids", () => {
    vi.stubGlobal("window", {});
    setSessions({ ready: true, list: [session("a", { state: "working", app: "codex" })] });
    stop = startAlerts();
    expect(texts()).toEqual([]);
    vi.stubGlobal("window", { PushManager: class {}, Notification: FakeNotification });
  });

  it("take alerts from the screen of the device once somebody has looked", async () => {
    const shown = (id: string): Shown => ({ data: { session: id }, closed: false, close() { this.closed = true; } });
    browser.shown = [shown("a"), shown("b"), shown("gone"), { ...shown("a"), data: {} }];
    setLooking(false);
    start(session("a", ask()), session("b"));
    await settle();
    // "gone" ended with some last words, and nobody has seen them.
    expect(browser.shown.map((alert) => alert.closed)).toEqual([false, true, false, false]);
    setLooking(true);
    await settle();
    expect(browser.shown.map((alert) => alert.closed)).toEqual([false, true, true, false]);
  });

  it("leave nothing behind after signing out", async () => {
    await turnOn();
    start(session("a", ask()));
    browser.shown = [{ data: { session: "a" }, closed: false, close() { this.closed = true; } }];
    setLogin({ state: "signed-out" });
    stop();
    await settle();
    expect(browser.shown[0]!.closed).toBe(true);
    expect(browser.badge).toBe(0);
    expect(FakePush.current).toBeNull();
  });

  it("tell the service worker whether an alert is needed", async () => {
    start(session("a"));
    const tell = (data: unknown) => new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = ({ data }) => { port1.close(); resolve(data); };
      serviceWorker.dispatchEvent(Object.assign(new Event("message"), { data, ports: [port2] }));
    });
    // This page has not heard of it, so somebody else has to say it.
    expect(await tell({ type: "alert", session: "a" })).toBe(false);
    setSessions("list", 0, "activity", ask());
    expect(await tell({ type: "alert", session: "a" })).toBe(true);
    setLooking(false);
    expect(await tell({ type: "alert", session: "a" })).toBe(false);
  });
});
