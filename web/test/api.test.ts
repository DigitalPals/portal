import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { windowEvents } from "./browser";
import { FakeStream, json } from "./fake-server";
import { eventParser, readEvents } from "../src/api/events";
import { api, sessionKey, setSessionKey, socketProtocols } from "../src/api/http";
import { checkSession, guardSignOut, session, signIn, signOut, signOutEverywhere, takePasskeyKey } from "../src/api/session";
import { FakePasskey, wallet } from "./passkey";

const user = { id: "u", username: "john" };
let answer: (path: string, init: RequestInit) => unknown;
let sent: { path: string; key: string | undefined }[];
const keyOf = (init: RequestInit) => (init.headers as Record<string, string>)["x-portal-key"];
/** What another tab of this browser does to the shared storage. */
const elsewhere = (key: string) => { setSessionKey(key); windowEvents.dispatchEvent(Object.assign(new Event("storage"), { key: "portal.key" })); };
const flush = () => new Promise((resolve) => setTimeout(resolve));

beforeEach(async () => {
  sent = [];
  answer = () => json(user);
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => { sent.push({ path, key: keyOf(init) }); return answer(path, init); });
  setSessionKey("first");
  await checkSession();
  sent = [];
});
afterEach(() => { guardSignOut(async () => true); vi.useRealTimers(); });

describe("the session key", () => {
  it("goes with every request and every socket", async () => {
    await api("GET", "/api/sessions");
    expect(sent).toEqual([{ path: "/api/sessions", key: "first" }]);
    expect(socketProtocols()).toEqual(["portal", "first"]);
    setSessionKey("");
    expect(socketProtocols()).toEqual(["portal"]);
  });

  it("is dropped, and the sign-in page shown, after a 401", async () => {
    answer = () => json({ error: "sign in first" }, 401);
    await expect(api("GET", "/api/sessions")).rejects.toThrow("sign in first");
    expect(sessionKey()).toBe("");
    expect(session()).toEqual({ state: "signed-out" });
  });

  it("survives a 401 for the key from before another tab signed in again", async () => {
    answer = (_, init) => { if (keyOf(init) === "second") return json({ ok: true }); setSessionKey("second"); return json({}, 401); };
    expect(await api("GET", "/api/sessions")).toEqual({ ok: true });
    expect(sessionKey()).toBe("second");
    expect(session().state).toBe("signed-in");
  });

  it("follows a sign-out and a sign-in in another tab", async () => {
    elsewhere("");
    expect(session()).toEqual({ state: "signed-out" });
    elsewhere("second");
    await flush();
    expect(session()).toEqual({ state: "signed-in", user });
  });

  it("stays in memory when the browser blocks storage", async () => {
    const storage = localStorage;
    vi.stubGlobal("localStorage", { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); }, removeItem() { throw new Error("blocked"); } });
    setSessionKey("memory");
    expect(sessionKey()).toBe("memory");
    setSessionKey("");
    expect(sessionKey()).toBe("");
    vi.stubGlobal("localStorage", storage);
  });
});

describe("signing out", () => {
  it("works without the server", async () => {
    answer = () => { throw new TypeError("network"); };
    await signOut();
    expect(sessionKey()).toBe("");
    expect(session()).toEqual({ state: "signed-out", chosen: true });
  });

  it("asks first", async () => {
    guardSignOut(async () => false);
    await signOut();
    expect(sent).toEqual([]);
    expect(session().state).toBe("signed-in");
  });

  it("signs out everywhere only when the server did it", async () => {
    answer = () => { throw new TypeError("network"); };
    await expect(signOutEverywhere()).rejects.toThrow("Can't reach Portal");
    expect(session().state).toBe("signed-in");
    answer = () => new Response(null, { status: 204 });
    await signOutEverywhere();
    expect(sent.at(-1)).toEqual({ path: "/api/web/session?everywhere=true", key: "first" });
    expect(session().state).toBe("signed-out");
  });
});

describe("event streams", () => {
  const read = (...pieces: string[]) => { const events: string[][] = []; const parse = eventParser((...event) => events.push(event)); pieces.forEach(parse); return events; };
  const text = 'event: sync\r\ndata: {"a":\r\ndata: 1}\r\n\r\n: still here\r\n\r\nid: 7\r\ndata:b: c\r\n\r\ndata\r\n\r\nevent: nothing\r\n\r\ndata: rest';
  const events = [["sync", '{"a":\n1}'], ["message", "b: c"], ["message", ""]];

  it("reads events however they are cut", () => {
    for (const form of [text, text.replaceAll("\r\n", "\n"), text.replaceAll("\r\n", "\r")]) {
      expect(read(form)).toEqual(events);
      expect(read(...form)).toEqual(events);
      for (let at = 1; at < form.length; at++) expect(read(form.slice(0, at), form.slice(at))).toEqual(events);
    }
  });

  it("keeps letters whole that were cut in two, and stops when told to", async () => {
    const bytes = new TextEncoder().encode("data: é\n\ndata: later\n\n");
    let out!: ReadableStreamDefaultController;
    let seen!: AbortSignal;
    answer = (_, init) => { seen = init.signal!; return new Response(new ReadableStream({ start: (controller) => { out = controller; } })); };
    const stop = new AbortController();
    const got: string[] = [];
    const done = readEvents("/events", stop.signal, (_, data) => { got.push(data); stop.abort(); });
    await flush();
    out.enqueue(bytes.slice(0, 7));
    await flush();
    out.enqueue(bytes.slice(7));
    await flush();
    expect(got).toEqual(["é"]);
    expect(seen.aborted).toBe(true);
    out.close();
    await done;
  });

  it("ends when the server closes the stream, and gives up on a silent one", async () => {
    vi.useFakeTimers();
    answer = (path, init) => new FakeStream(path, init.signal).response;
    const ended = vi.fn();
    readEvents("/events", new AbortController().signal, () => {}).then(ended, ended);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(ended).not.toHaveBeenCalled();
    FakeStream.last.mute = true;
    await vi.advanceTimersByTimeAsync(46_000);
    expect(ended).toHaveBeenCalled();
    expect(FakeStream.last.closed).toBe(true);
  });
});

describe("signing in", () => {
  it("opens the vault with the same answer, which the server does not get", async () => {
    const bodies: string[] = [];
    answer = (path, init) => {
      bodies.push(init.body as string);
      return path.endsWith("start") ? json({ flow_id: "f", public_key: { publicKey: { challenge: "AAAA", userVerification: "required", allowCredentials: [], extensions: { uvm: true } } } }) : json({ ...user, key: "second" });
    };
    const passkey = new FakePasskey("cGhvbmU");
    Object.assign(wallet, { passkeys: [passkey], asked: [] });
    await signIn();
    expect(session()).toEqual({ state: "signed-in", user });
    expect(sessionKey()).toBe("second");
    expect(wallet.asked).toHaveLength(1);
    expect(wallet.asked[0]).toMatchObject({ userVerification: "required", extensions: { uvm: true, prf: { eval: {} } } });
    expect(JSON.parse(bodies[1]!)).toMatchObject({ flow_id: "f", credential: { id: "cGhvbmU", extensions: {} } });
    for (const encoding of ["base64", "base64url", "hex"] as const) expect(bodies.join()).not.toContain(Buffer.from(passkey.answer(), "base64").toString(encoding));
    expect(takePasskeyKey()).toMatchObject({ credential: "cGhvbmU", key: { extractable: false } });
    expect(takePasskeyKey()).toBeUndefined();
  });

  it("works with a passkey that can't open the vault", async () => {
    answer = (path) => (path.endsWith("start") ? json({ flow_id: "f", public_key: { publicKey: { challenge: "AAAA" } } }) : json({ ...user, key: "second" }));
    Object.assign(wallet, { passkeys: [new FakePasskey("b2xk", false)], asked: [] });
    await signIn();
    expect(session().state).toBe("signed-in");
    expect(takePasskeyKey()).toBeNull();
    expect(takePasskeyKey()).toBeUndefined();
  });
});
