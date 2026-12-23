import { createEffect, createRoot } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, windowEvents } from "./browser";
import { json } from "./fake-server";
import { FakePasskey, wallet } from "./passkey";
import { api, request, sessionKey, setSessionKey } from "../src/api/http";
import { checkSession, session, signOut, takePasskeyKey, unlock } from "../src/api/session";
import { watchUse } from "../src/data/away";
import { currentTab } from "../src/lib/router";
import { closeOverlay, openOverlay, overlay } from "../src/shell/overlays";

const user = { id: "u", username: "john", lock_after_minutes: 15 };
const MINUTE = 60_000;
/** What the server knows. */
let locked: boolean, reachable: boolean, accepts: boolean, signedIn: boolean;
let sent: string[];
/** The last answer of the passkey. */
let answered: { only_open?: boolean } | undefined;
const flush = () => vi.advanceTimersByTimeAsync(0);
const passkey = new FakePasskey("cGhvbmU");

/** The rules of the server, for the requests that matter here. */
function answer(method: string, path: string): Response {
  if (!reachable) throw new TypeError("network");
  if (method === "DELETE" && path === "/api/web/session") { signedIn = false; return new Response(null, { status: 204 }); }
  if (!signedIn) return json({ error: "this browser is signed out" }, 401);
  if (path.endsWith("/confirm/start")) return json({ flow_id: "f", public_key: { publicKey: { challenge: "AAAA", allowCredentials: [] } } });
  if (path.endsWith("/confirm/finish")) { if (!accepts) return json({ error: "The passkey was not accepted." }, 400); locked = false; return json(user); }
  if (path === "/api/web/session") return json({ ...user, ...(locked && { locked }) });
  if (locked) return json({ error: "Portal is locked.", code: "locked" }, 423);
  return path.endsWith("/active") ? new Response(null, { status: 204 }) : json({ path });
}

const serviceWorker = Object.assign(new EventTarget(), { startMessages() {} });
vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { serviceWorker }));
vi.useFakeTimers();
watchUse();

beforeEach(async () => {
  vi.setSystemTime(Date.now() + 100 * MINUTE);
  localStorage.clear();
  Object.assign(wallet, { passkeys: [passkey], asked: [], wait: undefined });
  [locked, reachable, accepts, signedIn] = [false, true, true, true];
  page.visibilityState = "visible";
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => { sent.push(`${init.method} ${path}`); if (path.endsWith("/finish")) answered = JSON.parse(init.body as string); return answer(init.method!, path); });
  sent = [];
  setSessionKey("key");
  await checkSession();
  sent = [];
});
afterEach(() => { closeOverlay(); });

describe("a locked Portal", () => {
  it("makes every request wait, and shows the lock once", async () => {
    locked = true;
    const states: string[] = [];
    const stop = createRoot((dispose) => { createEffect(() => { states.push(session().state); }); return dispose; });
    const list = api("GET", "/api/sessions"), rename = api("PATCH", "/api/sessions/1", { display_name: "a" });
    await flush();
    expect(session()).toMatchObject({ state: "locked", user });
    expect(sent).toEqual(["GET /api/sessions", "PATCH /api/sessions/1"]);
    // Nothing was done, so nothing failed. Both go on when the owner is back.
    await unlock();
    expect(await list).toEqual({ path: "/api/sessions" });
    expect(await rename).toEqual({ path: "/api/sessions/1" });
    expect(states).toEqual(["signed-in", "locked", "signed-in"]);
    stop();
  });

  it("opens the vault with the same answer of the passkey", async () => {
    locked = true;
    await checkSession();
    expect(session().state).toBe("locked");
    await unlock();
    expect(wallet.asked).toHaveLength(1);
    // It confirms nothing else, also when the server never locked this login: a copy of it would profit.
    expect(answered?.only_open).toBe(true);
    expect(takePasskeyKey()).toMatchObject({ credential: passkey.id, key: { extractable: false } });
    // The sign-in itself stays the same.
    expect(sessionKey()).toBe("key");
  });

  it("stays locked when the passkey is not accepted, or when nobody answers", async () => {
    locked = true;
    await checkSession();
    accepts = false;
    await expect(unlock()).rejects.toThrow("not accepted");
    wallet.passkeys = [];
    await expect(unlock()).rejects.toThrow();
    reachable = false;
    await expect(unlock()).rejects.toThrow("Can't reach Portal");
    await checkSession();
    expect(session().state).toBe("locked");
  });

  it("tells who waits when the owner signs out instead", async () => {
    locked = true;
    const rename = api("PATCH", "/api/sessions/1", {}).catch((error: Error) => error);
    await flush();
    await signOut();
    expect(session()).toEqual({ state: "signed-out", chosen: true });
    expect(await rename).toMatchObject({ message: "You signed out before this was done.", status: 401 });
  });

  it("ends when this browser was signed out elsewhere", async () => {
    locked = true;
    await checkSession();
    signedIn = false;
    await expect(unlock()).rejects.toThrow();
    expect(session().state).toBe("signed-out");
    expect(sessionKey()).toBe("");
  });

  // Without an answer the service worker loads the page again, and a half written message is gone.
  it("goes to the terminal of an alert that is tapped, and shows it once Portal is open", async () => {
    locked = true;
    await checkSession();
    const answers: unknown[] = [];
    serviceWorker.dispatchEvent(Object.assign(new Event("message"), { data: { type: "open", session: "a" }, ports: [{ postMessage: (answer: unknown) => answers.push(answer) }] }));
    expect(answers).toEqual([true]);
    expect(session().state).toBe("locked");
    expect(currentTab()).toBe("a");
    // The others are for who is signed in.
    serviceWorker.dispatchEvent(Object.assign(new Event("message"), { data: { type: "alert", session: "a" }, ports: [{ postMessage: (answer: unknown) => answers.push(answer) }] }));
    expect(answers).toHaveLength(1);
  });

  it("closes a menu and every dialog, except a form that holds no secret", async () => {
    const lockWith = async (open: unknown) => {
      openOverlay(open as Parameters<typeof openOverlay>[0]);
      let menus = 1;
      page.querySelectorAll = () => [{ hidePopover: () => { menus--; } }];
      locked = true;
      await checkSession();
      page.querySelectorAll = () => [];
      const kind = overlay()?.kind;
      expect(menus).toBe(0);
      await unlock();
      closeOverlay();
      return kind;
    };
    for (const kind of ["host", "group", "snippet"]) expect(await lockWith({ kind }), kind).toBe(kind);
    // A key can be typed in more than one of these, and names of files are nobody's business either.
    for (const kind of ["vault-key", "vault-password", "put-key", "files", "palette", "ask", "shortcuts"]) expect(await lockWith({ kind }), kind).toBeUndefined();
  });
});

describe("somebody uses Portal", () => {
  const use = (type = "keydown") => { windowEvents.dispatchEvent(new Event(type)); return flush(); };
  const told = () => sent.filter((item) => item === "POST /api/web/session/active").length;

  it("and the server hears it once a minute at most", async () => {
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(told()).toBe(0); // a page that is only open says nothing
    await use("pointerdown");
    await use();
    expect(told()).toBe(1);
    await vi.advanceTimersByTimeAsync(MINUTE - 1000);
    await use();
    expect(told()).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    await use();
    expect(told()).toBe(2);
    // Another tab of this browser has just said it.
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    localStorage.setItem("portal.used", String(Date.now()));
    await use();
    expect(told()).toBe(2);
    // The clock of the device was set back.
    vi.setSystemTime(Date.now() - 60 * MINUTE);
    await use();
    expect(told()).toBe(3);
  });

  it("and says it again soon when the server did not hear it", async () => {
    reachable = false;
    await use();
    await use();
    expect(told()).toBe(1);
    reachable = true;
    await vi.advanceTimersByTimeAsync(10_000);
    await use();
    expect(told()).toBe(2);
  });

  it("but not behind the lock", async () => {
    locked = true;
    await checkSession();
    await use();
    expect(told()).toBe(0);
  });
});

describe("nobody is here", () => {
  const comeBack = () => { page.visibilityState = "visible"; page.dispatchEvent(new Event("visibilitychange")); };

  it("and a phone that wakes up shows the lock before the server says anything", async () => {
    page.visibilityState = "hidden";
    // It sleeps: no timer runs.
    vi.setSystemTime(Date.now() + 16 * MINUTE);
    locked = true;
    comeBack();
    expect(session().state).toBe("locked");
    await flush();
    expect(session().state).toBe("locked");
    expect(sent).toEqual(["GET /api/web/session"]);
  });

  it("but it opens again when the server knows better", async () => {
    vi.setSystemTime(Date.now() + 16 * MINUTE);
    comeBack();
    expect(session().state).toBe("locked");
    await flush();
    expect(session().state).toBe("signed-in");
    // Not again and again.
    sent = [];
    comeBack();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(sent).toEqual([]);
  });

  it("and it locks without the server too", async () => {
    reachable = false;
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(session().state).toBe("signed-in");
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(session().state).toBe("locked");
  });

  it("which is fine when this browser never locks", async () => {
    vi.stubGlobal("fetch", async () => json({ id: "u", username: "john" }));
    await checkSession();
    vi.setSystemTime(Date.now() + 1000 * MINUTE);
    comeBack();
    expect(session().state).toBe("signed-in");
  });

  it("until another tab has opened Portal", async () => {
    locked = true;
    await checkSession();
    locked = false;
    windowEvents.dispatchEvent(new Event("focus"));
    await flush();
    expect(session().state).toBe("signed-in");
    expect(wallet.asked).toHaveLength(0);
  });
});

it("a refusal says what the client can do about it", async () => {
  vi.stubGlobal("fetch", async () => json({ error: "Confirm this first.", code: "confirm" }, 403));
  await expect(request("DELETE", "/api/account/passkeys/1")).rejects.toMatchObject({ status: 403, code: "confirm", message: "Confirm this first." });
});
