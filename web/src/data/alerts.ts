import { createEffect, createRoot, createSignal, on } from "solid-js";
import { api, ApiError, request } from "../api/http";
import { session } from "../api/session";
import type { Session } from "../api/types";
import { appName, headline } from "../lib/activity";
import { looking } from "../lib/attention";
import { currentPage, currentTab, go } from "../lib/router";
import { readStorage, writeStorage } from "../lib/util";
import { takeBack, toast } from "../ui/toast";
import { sessionName } from "./names";
import { activeSessions, allSessions, needing } from "./sessions";

// Tells the owner when a terminal needs them: a message in Portal, the number on the app's
// icon, and alerts to this device when Portal is closed. Those go through the push service
// of the browser and are shown by the service worker, public/sw.js.

export interface AlertEvents {
  /** A program has a question, is done or has failed, or sends a notification itself. */
  attention: boolean;
  /** A command that ran for 30 seconds or longer has ended. */
  commands: boolean;
  bell: boolean;
}
export interface AlertDevice { id: string; name: string; created_at: string; this: boolean; events: AlertEvents }
export interface Alerts {
  available: boolean;
  /** Why not, in words. */
  reason?: string;
  public_key: string;
  /** When this browser signed in. */
  signed_in_at: string;
  devices: AlertDevice[];
}

/** What this browser was told to do. It outlives a sign-in, and so do alerts when the owner signs in again. */
interface Wish {
  events?: AlertEvents;
  /** The address that the server has, and since when. */
  endpoint?: string;
  since?: string;
  /** The offer to turn alerts on was made. It is made once. */
  offered?: boolean;
}
const KEY = "portal.alerts";
const readWish = () => readStorage<Wish>(localStorage, KEY, {});
const keepWish = (wish: Wish) => writeStorage(localStorage, KEY, wish);
export const wanted = (): boolean => readWish().events !== undefined;

export const DEFAULTS: AlertEvents = { attention: true, commands: true, bell: false };

const isApplePhone = () => /iphone|ipad/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
/** home-screen: only an app on the Home Screen of an iPhone or iPad gets alerts. */
export function support(): "yes" | "no" | "home-screen" {
  if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) return "yes";
  return isApplePhone() ? "home-screen" : "no";
}

/** Not told by the browser when it changes, so it is read again when the owner comes back. */
const [permission, setPermission] = createSignal<NotificationPermission>("Notification" in globalThis ? Notification.permission : "default");
export { permission };
const readPermission = () => { if ("Notification" in window) setPermission(Notification.permission); };

export const readAlerts = (): Promise<Alerts> => api<Alerts>("GET", "/api/alerts");

/** Where to undo a "Block", in the browser at hand. */
export function howToAllow(): string {
  const agent = navigator.userAgent;
  if (isApplePhone()) return "Turn them on in the settings of your device, under Notifications, Portal.";
  if (/android/i.test(agent)) return "Hold Portal's icon on your home screen, or tap the icon left of the address, and allow notifications.";
  if (/firefox/i.test(agent)) return "Click the icon left of the address and take away the block on notifications.";
  if (/safari/i.test(agent) && !/chrome|chromium/i.test(agent)) return "Allow them in Safari's settings, under Websites, Notifications.";
  return "Click the icon left of the address and turn on notifications.";
}

const NO_SERVICE = "Your browser can't reach its push service. In Brave, allow Google services for push messaging in the privacy settings.";
const PUSH_PATIENCE = 10_000;
const toBytes = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));

/** This browser's address at its push service. The server's key goes with it: messages from anybody else are refused. */
async function subscription(publicKey: string): Promise<PushSubscription> {
  await navigator.serviceWorker.register("/sw.js");
  const { pushManager } = await navigator.serviceWorker.ready;
  const key = toBytes(publicKey);
  const old = await pushManager.getSubscription();
  const oldKey = new Uint8Array(old?.options.applicationServerKey ?? []);
  if (old && oldKey.length === key.length && key.every((byte, at) => byte === oldKey[at])) return old;
  await old?.unsubscribe();
  // Some browsers have no push service and say so, others never answer.
  return Promise.race([
    pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }).catch((error: unknown) => {
      throw error instanceof DOMException && error.name === "AbortError" ? new Error(NO_SERVICE) : error;
    }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(NO_SERVICE)), PUSH_PATIENCE)),
  ]);
}

async function save(own: PushSubscription, events: AlertEvents): Promise<AlertDevice> {
  const { device } = await api<{ device: AlertDevice }>("PUT", "/api/alerts/device", { subscription: own.toJSON(), events });
  keepWish({ ...readWish(), events: device.events, endpoint: own.endpoint, since: device.created_at });
  return device;
}

/** Call it from a click: browsers only ask then. */
export async function turnOn(events = readWish().events ?? DEFAULTS): Promise<void> {
  const answer = await Notification.requestPermission();
  setPermission(answer);
  if (answer !== "granted") throw new Error(answer === "denied" ? `Your browser blocks alerts from Portal. ${howToAllow()}` : "Alerts stay off, because the browser got no answer.");
  await save(await subscription((await readAlerts()).public_key), events);
  if (offered) takeBack(offered);
}

export async function changeEvents(events: AlertEvents): Promise<void> {
  await save(await subscription((await readAlerts()).public_key), events);
}

/** The address that this browser has now, when it has one. */
const currentSubscription = async (): Promise<PushSubscription | null | undefined> => (await navigator.serviceWorker?.getRegistration())?.pushManager?.getSubscription();
/** The browser gives its address up, so that nothing can arrive any more. */
const unsubscribe = async (): Promise<void> => { await (await currentSubscription())?.unsubscribe(); };

export async function turnOff(id: string | undefined): Promise<void> {
  if (id) await removeDevice(id);
  keepWish({ offered: true });
  await unsubscribe();
}

export const removeDevice = (id: string): Promise<unknown> => request("DELETE", `/api/alerts/device/${id}`).catch((error: unknown) => {
  if (!(error instanceof ApiError && error.status === 404)) throw error; // It is gone already.
});
export const sendTest = (): Promise<unknown> => request("POST", "/api/alerts/test");

/**
 * Alerts belong to a sign-in on the server and end with it. After a new sign-in they start
 * again, and the server hears a new address when the browser got one.
 */
export async function keepUp(): Promise<void> {
  const wish = readWish();
  if (!wish.events || support() !== "yes" || Notification.permission !== "granted") return;
  const alerts = await readAlerts();
  const mine = alerts.devices.find((device) => device.this);
  if (!alerts.available) return;
  // The owner turned them off for this device in another browser. With another address it was the
  // push service: the browser moved while Portal was closed, and the server heard that the old one is gone.
  const sameLogin = Date.parse(alerts.signed_in_at) <= Date.parse(wish.since ?? "");
  if (!mine && sameLogin && (await currentSubscription())?.endpoint === wish.endpoint) return turnOff(undefined);
  const own = await subscription(alerts.public_key);
  if (!mine || own.endpoint !== wish.endpoint) await save(own, mine?.events ?? wish.events);
}

/** Alerts on the screen of this device about what the owner has seen. */
async function tidyUp(waiting: Set<string>, all: boolean): Promise<void> {
  const registration = await navigator.serviceWorker?.getRegistration();
  const running = new Set(activeSessions().map(({ session_id }) => session_id));
  for (const alert of await registration?.getNotifications() ?? []) {
    const id = (alert.data as { session?: string } | null)?.session;
    // What a session said last has no place in the list of running ones. It goes when somebody is here to see it.
    if (id && !waiting.has(id) && (all || running.has(id))) alert.close();
  }
}

/** The start of what a program says. The rest is in its terminal. */
const start = (text: string) => (text.length > 90 ? `${text.slice(0, 88).replace(/\s+\S*$/, "")}…` : text);

/** A message in Portal, for who is here but looks at something else. What it was about, and its text. */
interface Told { what?: string; text?: string }
function tell(item: Session): Told {
  const activity = item.activity!, { message } = activity, what = headline(activity);
  const text = `${sessionName(item)}: ${what}${message ? `. ${start(message)}` : ""}`;
  toast(text, { action: { label: "Go to it", run: () => go({ tab: item.session_id }), leads: true } });
  return { what, text };
}

let offered: string | undefined;
/** `app`: the first program that can tell what it does. */
function offer(app: string): void {
  const can = support();
  if (can === "no" || permission() === "denied") return;
  keepWish({ ...readWish(), offered: true });
  offered = `Portal can alert this device when ${appName(app)} needs you.`;
  toast(offered, {
    duration: 30_000,
    action: can === "yes"
      ? { label: "Turn on", run: () => { turnOn().then(() => toast("Alerts are on for this device.", { kind: "ok" }), (error: Error) => toast(error.message, { kind: "error" })); } }
      : { label: "Show how", run: () => go({ page: "settings" }), leads: true },
  });
}

/** Runs while somebody is signed in. Returns a function that stops it. */
export function startAlerts(): () => void {
  const listeners = new AbortController();
  /** The messages about needs, by session. A need is told once, and again when it becomes another one. */
  const told = new Map<string, Told>();
  let first = true;

  const dispose = createRoot((dispose) => {
    createEffect(() => {
      if (!allSessions.ready) return;
      const list = needing(), front = currentTab(), waiting = new Set(list.map(({ session_id }) => session_id));
      navigator.setAppBadge?.(list.length).catch(() => {});
      for (const [id, { text }] of told) {
        if (waiting.has(id)) continue;
        if (text) takeBack(text);
        told.delete(id);
      }
      for (const item of list) {
        const id = item.session_id;
        // Who opens Portal sees what waits in the lists. On the page with all sessions a card says it.
        if (first || id === front || currentPage() === "sessions") { if (!told.has(id)) told.set(id, {}); }
        else if (!told.has(id)) { if (looking()) told.set(id, tell(item)); }
        else {
          // It failed after all, or it needs something else now.
          const { what, text } = told.get(id)!;
          if (text && what !== headline(item.activity!)) { takeBack(text); told.set(id, tell(item)); }
        }
      }
      first = false;
      tidyUp(waiting, looking()).catch(() => {});
    });
    // The first program that can tell what it does is the moment to say what that is good for. The settings say it themselves.
    createEffect(() => {
      const app = looking() && currentPage() !== "settings" && activeSessions().map(({ activity }) => activity?.state && activity.app).find(Boolean);
      if (app && !wanted() && !readWish().offered) offer(app);
    });
    createEffect(on(looking, readPermission));
    return dispose;
  });

  navigator.serviceWorker?.addEventListener("message", ({ data, ports }) => {
    if (data?.type === "renewed") keepUp().catch(() => {});
    // An alert is not needed for who is here and has the message above. This page may not have heard of it.
    if (data?.type === "alert") ports[0]?.postMessage(looking() && needing().some(({ session_id }) => session_id === data.session));
  }, { signal: listeners.signal });
  navigator.serviceWorker?.startMessages();
  keepUp().catch(() => {});

  return () => {
    listeners.abort();
    dispose();
    navigator.setAppBadge?.(0).catch(() => {});
    // The server has ended them with the sign-in. What is on the screen has names in it.
    if (session().state === "signed-out") {
      unsubscribe().catch(() => {});
      tidyUp(new Set(), true).catch(() => {});
    }
  };
}
