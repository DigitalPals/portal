import { unwrap } from "solid-js/store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, windowEvents } from "./browser";
import { FakeServer, FakeStream, host, json } from "./fake-server";
import { onLocked, onUnauthorized, setSessionKey } from "../src/api/http";
import { dropUnsaved, edit, online, preload, refresh, startSync, sync, unsaved } from "../src/data/sync";

const hosts = () => sync.services.hosts.payload.hosts;
const rename = (n: number, name: string) => edit("hosts", (draft) => { const item = draft.hosts.find((entry) => entry.id === host(n).id); if (item) item.name = name; });
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const outcome = (promise: Promise<unknown>) => {
  const result: { value?: "saved" | string } = {};
  promise.then(() => { result.value = "saved"; }, (error: Error) => { result.value = error.message; });
  return result;
};
let stop: ReturnType<typeof startSync> | undefined;
let server: FakeServer;
const start = async (with_: FakeServer) => {
  server = with_;
  stop = startSync();
  await settle();
  server.tell();
  await settle();
  server.requests = [];
};

beforeEach(() => { vi.useFakeTimers(); FakeStream.all = []; page.visibilityState = "visible"; });
afterEach(() => { stop?.(); stop = undefined; dropUnsaved(); setSessionKey(""); onUnauthorized(() => {}); vi.useRealTimers(); });

describe("saving", () => {
  it("shows an edit at once and sends the whole payload with unknown fields", async () => {
    await start(new FakeServer([host(1, { color: "blue" } as never), host(2)]));
    const saved = outcome(rename(2, "new"));
    expect(hosts()[1]!.name).toBe("new");
    expect(unsaved()).toBe(1);
    await settle();
    expect(saved.value).toBe("saved");
    expect(unsaved()).toBe(0);
    expect(Object.keys(server.saves[0]!.body.services)).toEqual(["hosts"]);
    expect(server.saves[0]!.body.services.hosts.payload).toEqual({ hosts: [{ ...host(1), color: "blue" }, { ...host(2), name: "new" }], groups: [] });
    expect(server.reads).toHaveLength(0);
  });

  it("saves edits made together in one request", async () => {
    await start(new FakeServer([host(1), host(2)]));
    const all = outcome(Promise.all([rename(1, "a"), rename(2, "b"), edit("snippets", (draft) => { draft.snippets.push({ id: "s" } as never); })]));
    await settle();
    expect(all.value).toBe("saved");
    expect(server.saves).toHaveLength(1);
  });

  it("does not send an edit that changes nothing", async () => {
    await start(new FakeServer([host(1)]));
    const saved = outcome(rename(1, "host-1"));
    await settle();
    expect(saved.value).toBe("saved");
    expect(server.requests).toHaveLength(0);
  });

  it("applies the edit again after a conflict", async () => {
    await start(new FakeServer([host(1), host(2)]));
    server.announce = false;
    server.change("hosts", (draft) => { draft.hosts[0].name = "elsewhere"; });
    const saved = outcome(rename(2, "web"));
    await settle(1000);
    expect(saved.value).toBe("saved");
    expect(server.services.hosts.payload.hosts.map((item: any) => item.name)).toEqual(["elsewhere", "web"]);
    expect(hosts().map((item) => item.name)).toEqual(["elsewhere", "web"]);
  });

  it("gives up after a series of conflicts and shows the server's data again", async () => {
    await start(new FakeServer([host(1)]));
    server.before = (method) => (method === "PUT" ? json({ error: "revision conflict" }, 409) : undefined);
    const saved = outcome(rename(1, "web"));
    await settle(10_000);
    expect(saved.value).toMatch(/Other devices kept changing/);
    expect(server.saves).toHaveLength(6);
    expect(hosts()[0]!.name).toBe("host-1");
    await settle(120_000);
    expect(server.saves).toHaveLength(6);
  });

  it("rejects and reverts when the server refuses", async () => {
    await start(new FakeServer([host(1)]));
    server.before = (method) => (method === "PUT" ? json({ error: "too large" }, 413) : undefined);
    const saved = outcome(rename(1, "web"));
    await settle();
    expect(saved.value).toBe("too large");
    expect(hosts()[0]!.name).toBe("host-1");
    expect(unsaved()).toBe(0);
  });

  it("rejects only the edit that throws", async () => {
    await start(new FakeServer([host(1)]));
    const bad = outcome(edit("hosts", (draft) => { draft.hosts[0]!.name = "half done"; throw new Error("deleted elsewhere"); }));
    const good = outcome(edit("hosts", (draft) => { draft.hosts[0]!.port = 23; }));
    await settle();
    expect(bad.value).toBe("deleted elsewhere");
    expect(good.value).toBe("saved");
    expect(server.services.hosts.payload.hosts[0]).toEqual({ ...host(1), port: 23 });
  });

  it("keeps an edit made during a save", async () => {
    await start(new FakeServer([host(1)]));
    const release = Promise.withResolvers<void>();
    server.before = async (method) => { if (method === "PUT") await release.promise; };
    const first = outcome(rename(1, "one"));
    await settle();
    const second = outcome(edit("hosts", (draft) => { draft.hosts[0]!.port = 23; }));
    await settle();
    expect(hosts()[0]).toMatchObject({ name: "one", port: 23 });
    release.resolve();
    await settle();
    expect([first.value, second.value]).toEqual(["saved", "saved"]);
    expect(server.services.hosts.payload.hosts[0]).toMatchObject({ name: "one", port: 23 });
  });
});

describe("losing the server", () => {
  it("keeps edits while offline and saves them later", async () => {
    await start(new FakeServer([host(1)]));
    server.before = () => { throw new TypeError("network"); };
    const saved = outcome(rename(1, "web"));
    await settle(5000);
    expect(online()).toBe(false);
    expect(saved.value).toBeUndefined();
    expect(hosts()[0]!.name).toBe("web");
    const leave = new Event("beforeunload", { cancelable: true });
    windowEvents.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(true);
    server.before = () => undefined;
    await settle(10_000);
    expect(saved.value).toBe("saved");
    expect(online()).toBe(true);
  });

  it("treats 502 from a proxy like being offline", async () => {
    await start(new FakeServer([host(1)]));
    server.before = () => new Response("Bad gateway", { status: 502 });
    const saved = outcome(rename(1, "web"));
    await settle(3000);
    expect(saved.value).toBeUndefined();
    server.before = () => undefined;
    await settle(10_000);
    expect(saved.value).toBe("saved");
  });

  it("does not save twice when only the answer got lost", async () => {
    await start(new FakeServer([host(1)]));
    server.after = (method) => { if (method === "PUT") { server.after = () => undefined; throw new TypeError("network"); } };
    const saved = outcome(edit("hosts", (draft) => { if (!draft.hosts.some((item) => item.id === host(9).id)) draft.hosts.push(host(9)); }));
    await settle(5000);
    expect(saved.value).toBe("saved");
    expect(server.services.hosts.payload.hosts).toHaveLength(2);
    expect(hosts()).toHaveLength(2);
  });

  it("opens the stream again after a server restart", async () => {
    await start(new FakeServer([host(1)]));
    server.announce = false;
    FakeStream.last.fail();
    expect(online()).toBe(true);
    server.change("hosts", (draft) => { draft.hosts[0].name = "elsewhere"; });
    await settle(2000);
    expect(FakeStream.open()).toHaveLength(1);
    server.tell();
    await settle();
    expect(hosts()[0]!.name).toBe("elsewhere");
  });

  it("asks the server why when the stream keeps failing", async () => {
    await start(new FakeServer([host(1)]));
    const signedOut = vi.fn();
    onUnauthorized(signedOut);
    server.before = () => json({ error: "sign in first" }, 401);
    FakeStream.last.fail();
    await settle(1100);
    FakeStream.last.fail();
    await settle();
    expect(signedOut).toHaveBeenCalled();
  });

  it("does not trust a stream from before the server was away", async () => {
    await start(new FakeServer([host(1)]));
    server.before = () => { throw new TypeError("network"); };
    rename(1, "web").catch(() => {});
    await settle(500);
    const dead = FakeStream.last;
    server.before = () => undefined;
    await settle(5000);
    expect(dead.closed).toBe(true);
    expect(FakeStream.open()).toHaveLength(1);
  });

  it("opens a new stream after a long sleep", async () => {
    await start(new FakeServer([host(1)]));
    page.visibilityState = "hidden";
    page.dispatchEvent(new Event("visibilitychange"));
    vi.setSystemTime(Date.now() + 3_600_000);
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(FakeStream.all).toHaveLength(2);
    expect(FakeStream.open()).toHaveLength(1);
  });

  it("notices that the computer slept with the page in front", async () => {
    await start(new FakeServer([host(1)]));
    await settle(600_000);
    expect(FakeStream.all).toHaveLength(1);
    vi.setSystemTime(Date.now() + 3_600_000);
    await settle(60_000);
    expect(FakeStream.all).toHaveLength(2);
  });

  it("notices a stream that went silent", async () => {
    await start(new FakeServer([host(1)]));
    FakeStream.last.mute = true;
    server.before = () => { throw new TypeError("network"); };
    await settle(50_000);
    expect(online()).toBe(false);
    server.before = () => undefined;
    await settle(30_000);
    expect(online()).toBe(true);
    expect(FakeStream.open()).toHaveLength(1);
  });

  it("checks at once when the network goes, and trusts only the server's answer", async () => {
    await start(new FakeServer([host(1)]));
    windowEvents.dispatchEvent(new Event("offline"));
    await settle();
    expect(online()).toBe(true);
    server.before = () => { throw new TypeError("network"); };
    windowEvents.dispatchEvent(new Event("offline"));
    await settle();
    expect(online()).toBe(false);
    server.before = () => undefined;
    windowEvents.dispatchEvent(new Event("online"));
    await settle();
    server.tell();
    await settle();
    expect(online()).toBe(true);
  });

  it("takes an answer that breaks off for a lost connection", async () => {
    await start(new FakeServer([host(1)]));
    server.after = (method) => { if (method === "PUT") { server.after = () => undefined; return new Response('{"servi'); } };
    const saved = outcome(rename(1, "web"));
    await settle(5000);
    expect(saved.value).toBe("saved");
    expect(server.services.hosts.payload.hosts[0].name).toBe("web");
  });

  it("reports an error when the first load fails, and recovers by itself", async () => {
    server = new FakeServer([host(1)]);
    server.before = () => { throw new TypeError("network"); };
    stop = startSync();
    await settle();
    expect(sync.ready).toBe(false);
    expect(sync.error).toMatch(/Can't reach Portal/);
    server.before = () => undefined;
    await settle(5000);
    expect(sync.ready).toBe(true);
    expect(sync.error).toBeUndefined();
  });
});

describe("changes from other devices", () => {
  it("does not miss one that is announced during a save", async () => {
    await start(new FakeServer([host(1)]));
    server.after = (method) => {
      if (method !== "PUT") return;
      server.after = () => undefined;
      server.change("snippets", (draft) => { draft.snippets.push({ id: "s1", name: "from elsewhere" }); });
    };
    const saved = outcome(rename(1, "web"));
    await settle();
    expect(saved.value).toBe("saved");
    expect(sync.services.snippets.payload.snippets[0]!.name).toBe("from elsewhere");
  });

  it("does not miss one that is announced during a read, and does not loop", async () => {
    await start(new FakeServer([host(1)]));
    server.after = (method) => {
      if (method !== "GET") return;
      server.after = () => undefined;
      server.change("hosts", (draft) => { draft.hosts[0].name = "second"; });
    };
    server.change("hosts", (draft) => { draft.hosts[0].name = "first"; });
    await settle();
    expect(hosts()[0]!.name).toBe("second");
    expect(server.reads).toHaveLength(2);
  });

  it("reads nothing when the revisions are known", async () => {
    await start(new FakeServer([host(1)]));
    server.tell();
    await settle();
    expect(server.requests).toHaveLength(0);
  });

  it("never lets an older read overwrite a save", async () => {
    await start(new FakeServer([host(1)]));
    const release = Promise.withResolvers<void>();
    server.after = async (method) => { if (method === "GET") await release.promise; };
    void refresh();
    await settle();
    const saved = outcome(rename(1, "web"));
    await settle();
    expect(server.saves).toHaveLength(0);
    release.resolve();
    await settle();
    expect(saved.value).toBe("saved");
    expect(hosts()[0]!.name).toBe("web");
  });

  it("keeps the identity of hosts that did not change", async () => {
    await start(new FakeServer([host(1), host(2), host(3)]));
    const [, second, third] = hosts().map((item) => unwrap(item));
    const tags = unwrap(hosts()[2]!.tags);
    server.change("hosts", (draft) => { draft.hosts.splice(0, 1); draft.hosts[0].name = "x"; });
    await settle();
    expect(unwrap(hosts()[0])).toBe(second);
    expect(unwrap(hosts()[1])).toBe(third);
    expect(unwrap(hosts()[1]!.tags)).toBe(tags);
  });
});

describe("the first load", () => {
  it("uses the read that began next to the sign-in check", async () => {
    setSessionKey("k");
    server = new FakeServer([host(1)]);
    preload();
    stop = startSync();
    await settle();
    expect(hosts()).toHaveLength(1);
    expect(server.reads).toHaveLength(1);
  });

  it("reads again when that one failed or belongs to an older sign-in", async () => {
    setSessionKey("k");
    server = new FakeServer([host(1)]);
    server.before = () => { server.before = () => undefined; throw new TypeError("network"); };
    preload();
    stop = startSync();
    await settle();
    expect(hosts()).toHaveLength(1);
    stop();
    preload();
    setSessionKey("other");
    stop = startSync();
    await settle();
    expect(server.reads).toHaveLength(4);
  });
});

describe("signing out", () => {
  const leaving = () => { const event = new Event("beforeunload", { cancelable: true }); windowEvents.dispatchEvent(event); return event.defaultPrevented; };

  it("clears the data and ignores late answers", async () => {
    await start(new FakeServer([host(1)]));
    const release = Promise.withResolvers<void>();
    server.before = async () => { await release.promise; };
    void refresh();
    await settle();
    stop!();
    expect(sync.ready).toBe(false);
    expect(hosts()).toHaveLength(0);
    const other = new FakeServer([host(5)]);
    stop = startSync();
    await settle();
    release.resolve();
    await settle();
    expect(hosts().map((item) => item.name)).toEqual(["host-5"]);
    const next = outcome(rename(5, "after"));
    await settle();
    expect(next.value).toBe("saved");
    expect(other.saves).toHaveLength(1);
  });

  it("keeps edits when the sign-in ends by itself, and saves them when the same user is back", async () => {
    await start(new FakeServer([host(1)]));
    onUnauthorized(() => { stop!(); });
    server.before = () => json({ error: "sign in first" }, 401);
    const saved = outcome(rename(1, "web"));
    await settle(60_000);
    expect(saved.value).toBeUndefined();
    expect(unsaved()).toBe(1);
    expect(leaving()).toBe(true);
    server.before = () => undefined;
    stop = startSync();
    await settle();
    expect(saved.value).toBe("saved");
    expect(server.services.hosts.payload.hosts[0].name).toBe("web");
    expect(unsaved()).toBe(0);
    expect(leaving()).toBe(false);
  });

  it("keeps the lists behind a lock for a dialog that waits, is silent, and saves once it is open", async () => {
    for (const changedElsewhere of [false, true]) {
      await start(new FakeServer([host(1), host(2)]));
      let open = () => {};
      onLocked(() => { stop!(true); return new Promise((resolve) => { open = resolve; }); });
      server.before = (method) => (method === "PUT" ? json({ error: "locked", code: "locked" }, 423) : undefined);
      const saved = outcome(rename(1, "web"));
      await settle(300_000);
      expect(hosts().map((item) => item.name)).toEqual(["web", "host-2"]);
      expect([sync.ready, unsaved(), saved.value]).toEqual([true, 1, undefined]);
      expect(server.requests).toHaveLength(1);
      expect(FakeStream.open()).toHaveLength(0);
      server.before = () => undefined;
      if (changedElsewhere) server.change("hosts", (draft) => { draft.hosts[1].name = "db"; });
      // The save that met the lock goes out again, next to the one of the new start.
      stop = startSync();
      open();
      await settle(2000);
      expect(saved.value).toBe("saved");
      expect(unsaved()).toBe(0);
      const names = ["web", changedElsewhere ? "db" : "host-2"];
      expect(server.services.hosts.payload.hosts.map((item: { name: string }) => item.name)).toEqual(names);
      expect(hosts().map((item) => item.name)).toEqual(names);
      stop();
    }
  });

  it("does not save them for someone else", async () => {
    await start(new FakeServer([host(1)]));
    server.before = () => { throw new TypeError("network"); };
    const saved = outcome(rename(1, "web"));
    await settle();
    stop!();
    const other = new FakeServer([host(1)]);
    stop = startSync("someone else");
    await settle();
    expect(saved.value).toMatch(/Someone else signed in/);
    expect(other.saves).toHaveLength(0);
    expect(hosts()[0]!.name).toBe("host-1");
  });

  it("drops them when the user chose to sign out", async () => {
    await start(new FakeServer([host(1)]));
    server.before = () => { throw new TypeError("network"); };
    const saved = outcome(rename(1, "web"));
    await settle();
    stop!();
    dropUnsaved();
    await settle();
    expect(saved.value).toMatch(/You signed out/);
    expect(unsaved()).toBe(0);
    expect(leaving()).toBe(false);
  });

  it("stops every timer and stream", async () => {
    await start(new FakeServer([host(1)]));
    server.before = () => { throw new TypeError("network"); };
    rename(1, "x").catch(() => {});
    FakeStream.last.fail();
    await settle(50);
    stop!();
    stop = undefined;
    server.requests = [];
    await settle(300_000);
    expect(server.requests).toHaveLength(0);
    expect(FakeStream.open()).toHaveLength(0);
  });
});

it("stays quick with 500 hosts", async () => {
  await start(new FakeServer(Array.from({ length: 500 }, (_, n) => host(n + 1))));
  const begin = performance.now();
  for (let n = 1; n <= 20; n++) rename(n, `r${n}`).catch(() => {});
  const each = (performance.now() - begin) / 20;
  await settle();
  console.info(`edit with 500 hosts: ${each.toFixed(1)} ms`);
  expect(each).toBeLessThan(50);
});
