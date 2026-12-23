// Portal's service worker. It shows alerts when a terminal needs the owner, also when Portal is closed. It keeps no files
// and answers no requests, so it can never bring back an old Portal. What an alert says comes from server/src/web/alerts.rs.
const ICON = "/icon-192.png";
const BADGE = "/badge.png";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("push", (event) => event.waitUntil(show(event.data)));
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(open(event.notification.data?.session));
});
self.addEventListener("pushsubscriptionchange", (event) => event.waitUntil(renew(event)));

const pages = () => self.clients.matchAll({ type: "window", includeUncontrolled: true });

/** Ask a page of Portal to do it. `false` when it is not up to that, because it has not loaded yet for example. */
const ask = (page, message) => new Promise((resolve) => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = ({ data }) => resolve(data === true);
  setTimeout(resolve, 700, false);
  page.postMessage(message, [port2]);
});

async function show(data) {
  let alert = {};
  // Browsers take alerts away from who shows nothing, so something is shown whatever arrives.
  try { alert = data.json(); } catch { /* the words below */ }
  const { session, title = "Portal", body = "A terminal needs you", waiting } = alert;
  if (Array.isArray(waiting)) {
    for (const old of await self.registration.getNotifications()) {
      if (old.data?.session && !waiting.includes(old.data.session)) old.close();
    }
    await self.navigator.setAppBadge?.(waiting.length).catch(() => {});
  }
  if (session) {
    const front = (await pages()).find((page) => page.focused && page.visibilityState === "visible");
    // The page in front says it itself. Safari wants to see every alert, also then.
    if (front && await ask(front, { type: "alert", session }) && !(await isSafari())) return;
  }
  await self.registration.showNotification(title, { body, tag: session ?? "portal", renotify: true, icon: ICON, badge: BADGE, data: { session } });
}

async function isSafari() {
  const subscription = await self.registration.pushManager.getSubscription();
  return subscription !== null && new URL(subscription.endpoint).hostname.endsWith(".push.apple.com");
}

/** Go to the terminal in a window that is open, else in a new one. */
async function open(session) {
  const path = session ? `/t/${session}` : "/";
  const all = await pages();
  const page = all.find((page) => page.url.endsWith(path)) ?? all.find((page) => page.visibilityState === "visible") ?? all[0];
  if (!page) return self.clients.openWindow(path);
  // Not every browser allows this, and the terminal can open in that window all the same.
  await page.focus().catch(() => {});
  // A page that goes there itself keeps its other terminals.
  if (session && !(await ask(page, { type: "open", session }))) await page.navigate(path);
}

/** The browser moved to another address. Only a page can prove who is signed in, so a page tells the server. */
async function renew({ oldSubscription, newSubscription }) {
  if (!newSubscription && oldSubscription) await self.registration.pushManager.subscribe(oldSubscription.options);
  for (const page of await pages()) page.postMessage({ type: "renewed" });
}
