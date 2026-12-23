import { beforeEach, describe, expect, it, vi } from "vitest";
import { json } from "./fake-server";
import { windowEvents } from "./browser";
vi.mock("../src/ui/toast", () => ({ toast: vi.fn() }));
import { setSessionKey } from "../src/api/http";
import { checkSession, lock, session } from "../src/api/session";
import { openTab, tabs, updateTab } from "../src/data/tabs";
import { arrived, startUpload, stopUploads, uploadsOf } from "../src/files/transfers";
import { registerTerminal } from "../src/terminal/registry";
import { toast, type ToastOptions } from "../src/ui/toast";

/** The browser's end of an upload. The test plays the server. */
class FakeXhr {
  static all: FakeXhr[] = [];
  static get last(): FakeXhr { return FakeXhr.all.at(-1)!; }
  upload: { onprogress?: (event: { loaded: number }) => void } = {};
  headers: Record<string, string> = {};
  method = ""; url!: URL; body?: File; status = 0; responseText = ""; aborted = false;
  onload = () => {}; onerror = () => {}; onabort = () => {};
  open(method: string, path: string) { this.method = method; this.url = new URL(path, "http://portal.test"); }
  setRequestHeader(name: string, value: string) { this.headers[name] = value; }
  send(body: File) { this.body = body; FakeXhr.all.push(this); }
  abort() { this.aborted = true; this.onabort(); }
  answer(status: number, body: object) { this.status = status; this.responseText = JSON.stringify(body); this.onload(); }
  get path(): string { return this.url.searchParams.get("path")!; }
  /** The server has it, under the name that was asked for. */
  done() { this.answer(200, { path: this.path, size: this.body!.size }); }
}
const flush = () => new Promise((resolve) => setTimeout(resolve));
const file = (name: string, size = 100) => ({ file: new File([new Uint8Array(size)], name), replace: false });
const messages = () => vi.mocked(toast).mock.calls.map(([text]) => text);
const action = (): NonNullable<ToastOptions["action"]> => vi.mocked(toast).mock.lastCall![1]!.action!;
function tab(id: string, name: string) {
  openTab({ id, name, target: { hostname: `${name}.test`, port: 22, username: "john" }, attach: true });
  updateTab(id, { status: "connected" });
  return tabs.find((item) => item.id === id)!;
}

beforeEach(async () => {
  for (const { id } of tabs) stopUploads(id);
  await flush();
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  vi.stubGlobal("fetch", async () => json({ id: "u", username: "john" }));
  setSessionKey("key");
  await checkSession();
  FakeXhr.all = [];
  vi.mocked(toast).mockClear();
});

describe("uploads", () => {
  it("of one session wait for each other, and say how far they are", async () => {
    const web = tab("s1", "web-1"), db = tab("s2", "db-1");
    startUpload(web, "/srv", [file("a.txt"), file("b.txt", 300)]);
    startUpload(web, "/", [file("c.txt")]);
    startUpload(db, "/tmp", [file("d.txt")]);
    await flush();
    expect(FakeXhr.all.map(({ path }) => path)).toEqual(["/srv/a.txt", "/tmp/d.txt"]);
    const [a, d] = FakeXhr.all as [FakeXhr, FakeXhr];
    expect(a).toMatchObject({ method: "PUT", headers: { "x-portal-key": "key", "content-type": "application/octet-stream" } });
    expect(a.url.pathname).toBe("/api/sessions/s1/files");
    expect(a.body!.name).toBe("a.txt");
    a.upload.onprogress!({ loaded: 60 });
    expect(uploadsOf(web)[0]).toMatchObject({ at: 0, sent: 60, size: 400, saving: false });
    a.upload.onprogress!({ loaded: 100 });
    expect(uploadsOf(web)[0]).toMatchObject({ sent: 100, saving: true });
    a.done();
    await flush();
    expect(arrived()).toEqual({ session: "s1", folder: "/srv", name: "a.txt" });
    expect(uploadsOf(web)[0]).toMatchObject({ at: 1, sent: 100, saving: false });
    FakeXhr.last.done();
    await flush();
    expect(messages()).toEqual(["2 files are on web-1."]);
    expect(FakeXhr.last.path).toBe("/c.txt");
    FakeXhr.last.done();
    d.done();
    await flush();
    expect(messages()).toEqual(["2 files are on web-1.", "c.txt is on web-1.", "d.txt is on db-1."]);
    expect([uploadsOf(web), uploadsOf(db)]).toEqual([[], []]);
  });

  it("never take the place of a file unless they were told to", async () => {
    const web = tab("s1", "web-1");
    startUpload(web, "/srv", [file("notes.md"), { ...file("app.log"), replace: true }]);
    await flush();
    // Somebody else made these in the meantime.
    for (const path of ["/srv/notes.md", "/srv/notes-2.md"]) {
      expect(FakeXhr.last.path).toBe(path);
      expect(FakeXhr.last.url.searchParams.has("replace")).toBe(false);
      FakeXhr.last.answer(409, { error: "Something with this name is there already.", code: "exists" });
      await flush();
    }
    expect(FakeXhr.last.path).toBe("/srv/notes-3.md");
    FakeXhr.last.done();
    await flush();
    expect(FakeXhr.last.url.searchParams.get("replace")).toBe("true");
    FakeXhr.last.done();
    await flush();
    expect(messages()).toEqual(["2 files are on web-1."]);
  });

  it("type the paths that the files got, quoted, in their own terminal", async () => {
    const web = tab("s1", "web-1"), put = vi.fn();
    const gone = registerTerminal("s1", { put } as never);
    startUpload(web, "/srv/my app", [file("it's.txt")]);
    await flush();
    FakeXhr.last.done();
    await flush();
    expect(action().label).toBe("Insert its path");
    action().run();
    expect(put.mock.calls).toEqual([["/srv/my\\ app/it\\'s.txt "]]);
    gone();
  });

  it("stop at the first problem, and go on from there when asked", async () => {
    const web = tab("s1", "web-1");
    startUpload(web, "/srv", [file("a"), file("b"), file("c"), file("d")]);
    await flush();
    FakeXhr.last.done();
    await flush();
    FakeXhr.last.answer(507, { error: "The host could not save the file. Its disk may be full.", code: "failed" });
    await flush();
    expect(messages()).toEqual(["a is on web-1.", "b and 2 other files were not uploaded. The host could not save the file. Its disk may be full."]);
    expect(uploadsOf(web)).toEqual([]);
    expect(FakeXhr.all).toHaveLength(2);
    action().run();
    await flush();
    expect(FakeXhr.last.path).toBe("/srv/b");
    FakeXhr.last.onerror();
    await flush();
    expect(messages().at(-1)).toContain("Can't reach Portal");
  });

  it("are gone at once when they are stopped, with those that wait", async () => {
    const web = tab("s1", "web-1");
    const asks = () => { const event = new Event("beforeunload", { cancelable: true }); windowEvents.dispatchEvent(event); return event.defaultPrevented; };
    expect(asks()).toBe(false);
    startUpload(web, "/srv", [file("a"), file("b")]);
    startUpload(web, "/srv", [file("c")]);
    await flush();
    expect(asks()).toBe(true);
    stopUploads("s1");
    await flush();
    expect(FakeXhr.all.map(({ aborted }) => aborted)).toEqual([true]);
    expect(uploadsOf(web)).toEqual([]);
    expect(messages()).toEqual([]);
    expect(asks()).toBe(false);
    // The next one starts fresh.
    startUpload(web, "/srv", [file("d")]);
    await flush();
    expect(FakeXhr.last.path).toBe("/srv/d");
  });

  it("go on behind the lock", async () => {
    startUpload(tab("s1", "web-1"), "/srv", [file("a"), file("b")]);
    await flush();
    lock();
    FakeXhr.last.done();
    await flush();
    expect(FakeXhr.last.path).toBe("/srv/b");
    FakeXhr.last.done();
    await flush();
    // Messages wait behind the lock by themselves.
    expect(messages()).toEqual(["2 files are on web-1."]);
  });

  it("end with the sign-in", async () => {
    const web = tab("s1", "web-1"), db = tab("s2", "db-1");
    startUpload(web, "/srv", [file("a"), file("b")]);
    startUpload(db, "/srv", [file("c")]);
    await flush();
    const [a, c] = FakeXhr.all as [FakeXhr, FakeXhr];
    a.answer(401, { error: "this browser is signed out" });
    await flush();
    expect(session().state).toBe("signed-out");
    expect(c.aborted).toBe(true);
    expect([uploadsOf(web), uploadsOf(db)]).toEqual([[], []]);
    expect(FakeXhr.all).toHaveLength(2);
  });
});
