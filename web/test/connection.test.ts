import "./browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openTab, tabs, updateTab } from "../src/data/tabs";
import { align, endOf, Tail } from "../src/terminal/bytes";
import { backoff, Connection, explain, type ConnectionOptions, type ConnectionState } from "../src/terminal/connection";

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);
const DTACH_CLEAR = "\x1b[H\x1b[J";

class FakeSocket {
  static all: FakeSocket[] = [];
  static get last() { return FakeSocket.all.at(-1)!; }
  binaryType = "blob";
  readyState = 0;
  bufferedAmount = 0;
  sent: (string | Uint8Array)[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() { FakeSocket.all.push(this); }
  send(data: string | Uint8Array) { this.sent.push(data); }
  close() { this.readyState = 3; }
  // What the server or the network does.
  async open() { this.readyState = 1; this.onopen?.(); await settle(); }
  say(message: object) { this.onmessage?.({ data: JSON.stringify(message) }); }
  print(output: string) { this.onmessage?.({ data: bytes(output).buffer }); }
  break() { this.readyState = 3; this.onclose?.(); }
  json() { return this.sent.filter((item) => typeof item === "string").map((item) => JSON.parse(item as string) as Record<string, unknown>); }
  of(type: string) { return this.json().filter((item) => item.type === type); }
  /** Bytes the server counts as processed. */
  acknowledged() { return this.of("ack").reduce((sum, ack) => sum + (ack.bytes as number), 0); }
  typed() { return this.sent.filter((item) => typeof item !== "string").map((item) => text(item as Uint8Array)).join(""); }
}

const settle = () => vi.advanceTimersByTimeAsync(0);

/** A connection with a pretend screen that shows everything as text. */
function setup(options: Partial<ConnectionOptions> = {}) {
  const states: ConnectionState[] = [];
  const screen = { shown: "", resets: 0, size: { cols: 80, rows: 24 }, full: false, late: undefined as (() => void)[] | undefined };
  const server = { session: { active: true } as { active: boolean } | undefined, log: "" };
  const connection = new Connection({
    id: "11111111-1111-4111-8111-111111111111",
    target: { hostname: "web-1", port: 22, username: "john" },
    attach: false, detectOs: () => false,
    screen: {
      size: () => screen.size,
      write: (data, done) => { screen.shown += text(data); if (screen.late) screen.late.push(done); else done(); },
      restore: async (data, fresh) => { if (fresh) { screen.shown = ""; screen.resets++; } screen.shown += text(data); },
      fullScreen: () => screen.full,
    },
    socket: () => new FakeSocket() as unknown as WebSocket,
    session: vi.fn(async () => server.session),
    output: vi.fn(async (limit: number) => bytes(server.log).slice(-limit)),
    onState: (state) => states.push(state),
    ...options,
  });
  return { connection, states, screen, server, status: () => connection.state.status };
}

async function connected(options: Partial<ConnectionOptions> = {}) {
  const all = setup(options);
  all.connection.start();
  await settle();
  await FakeSocket.last.open();
  FakeSocket.last.say({ type: "started", session_id: "x" });
  return all;
}

beforeEach(() => { vi.useFakeTimers(); FakeSocket.all = []; });
afterEach(() => { vi.useRealTimers(); });

describe("starting", () => {
  it("sends the start request first and reports the start", async () => {
    const { connection, states } = setup({ detectOs: () => true });
    connection.start();
    await FakeSocket.last.open();
    expect(FakeSocket.last.json()).toEqual([{
      session_id: "11111111-1111-4111-8111-111111111111", target_host: "web-1", target_port: 22, target_user: "john",
      cols: 80, rows: 24, flow_control: true, detect_os: true,
    }]);
    FakeSocket.last.say({ type: "started", session_id: "x" });
    expect(states.map((state) => state.status)).toEqual(["connecting", "connected"]);
  });

  it("asks for the system of the host until it is known", async () => {
    let unknown = true;
    const { connection } = await connected({ attach: true, detectOs: () => unknown });
    expect(FakeSocket.last.json()[0]).toMatchObject({ detect_os: true });
    unknown = false;
    connection.reconnect();
    await settle();
    await FakeSocket.last.open();
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.last.json()[0]).not.toHaveProperty("detect_os");
  });

  it("tells the server whether the owner is looking, also after a new connection", async () => {
    const { connection } = await connected();
    expect(FakeSocket.last.of("watching")).toEqual([]);
    connection.watch(true);
    connection.watch(true);
    connection.watch(false);
    expect(FakeSocket.last.of("watching").map((item) => item.visible)).toEqual([true, false]);
    connection.watch(true);
    connection.reconnect();
    await settle();
    await FakeSocket.last.open();
    expect(FakeSocket.last.of("watching")).toEqual([]);
    FakeSocket.last.say({ type: "started", session_id: "x" });
    expect(FakeSocket.last.of("watching")).toEqual([{ type: "watching", visible: true }]);
  });

  it("puts a key on the host and hears how that went", async () => {
    const { connection } = await connected();
    const good = connection.installKey("ssh-ed25519 AAAA"), bad = connection.installKey("ssh-ed25519 BBBB");
    const [first, second] = FakeSocket.last.of("install_key");
    expect(first).toMatchObject({ public_key: "ssh-ed25519 AAAA" });
    FakeSocket.last.say({ type: "install_key_result", request_id: second!.request_id, error: "no room" });
    FakeSocket.last.say({ type: "install_key_result", request_id: first!.request_id });
    await expect(good).resolves.toBeUndefined();
    await expect(bad).rejects.toThrow("no room");
    const lost = connection.installKey("ssh-ed25519 CCCC");
    connection.close();
    await expect(lost).rejects.toThrow("connection was lost");
    await expect(connection.installKey("x")).rejects.toThrow("not connected");
  });

  it("asks for a key again after a new connection, until the session is over", async () => {
    const { connection } = await connected();
    let there = false;
    const waiting = connection.installKey("ssh-ed25519 AAAA").then(() => { there = true; });
    const asked = FakeSocket.last.of("install_key");
    connection.reconnect();
    await settle();
    await FakeSocket.last.open();
    // Not before the server says that the session is there.
    expect(FakeSocket.last.of("install_key")).toEqual([]);
    FakeSocket.last.say({ type: "started", session_id: "x" });
    expect(FakeSocket.last.of("install_key")).toEqual(asked);
    expect(there).toBe(false);
    FakeSocket.last.say({ type: "install_key_result", request_id: asked[0]!.request_id });
    await waiting;

    const never = connection.installKey("ssh-ed25519 BBBB");
    FakeSocket.last.say({ type: "closed" });
    await expect(never).rejects.toThrow("The session ended before the key was on the host.");
  });

  it("passes the key straight into the start request and keeps no copy", async () => {
    const { connection } = await connected({ privateKey: async () => "SECRET-KEY" });
    expect(FakeSocket.last.json()[0]!.private_key).toBe("SECRET-KEY");
    expect(JSON.stringify(Object.values(connection).filter((value) => typeof value !== "function" && !(value instanceof FakeSocket)))).not.toContain("SECRET-KEY");
  });

  it("offers to go on without a key that cannot be used", async () => {
    const { connection } = setup({ privateKey: async () => { throw new Error("The vault is locked."); } });
    connection.start();
    await settle();
    expect(connection.state).toEqual({ status: "failed", error: "The vault is locked.", key: true });
    expect(FakeSocket.last.sent).toEqual([]);
    connection.retry(true);
    await FakeSocket.last.open();
    expect(FakeSocket.last.json()[0]).not.toHaveProperty("private_key");
  });

  it("asks for the passkey before anything goes to the server, once per session", async () => {
    let answer!: { yes(): void; no(error: Error): void };
    const unlock = vi.fn(() => new Promise<void>((yes, no) => { answer = { yes, no }; }));
    const before = FakeSocket.all.length;
    const { connection } = setup({ unlock, privateKey: async () => "SECRET-KEY" });
    connection.start();
    // The owner can take all the time they need.
    await vi.advanceTimersByTimeAsync(300_000);
    expect(connection.state.status).toBe("connecting");
    expect(FakeSocket.all).toHaveLength(before);
    answer.no(new Error("You closed the question."));
    await settle();
    expect(connection.state).toEqual({ status: "failed", error: "You closed the question.", key: true });
    connection.retry();
    answer.yes();
    await settle();
    await FakeSocket.last.open();
    expect(FakeSocket.last.json()[0]!.private_key).toBe("SECRET-KEY");
    FakeSocket.last.say({ type: "started", session_id: "x" });
    FakeSocket.last.break();
    await vi.advanceTimersByTimeAsync(2000);
    expect(FakeSocket.all).toHaveLength(before + 2);
    expect(unlock).toHaveBeenCalledTimes(2);
  });

  it("does not ask for the passkey when the owner goes on without the key, or attaches", async () => {
    const unlock = vi.fn(async () => { throw new Error("You closed the question."); });
    const { connection } = setup({ unlock });
    connection.start();
    await settle();
    connection.retry(true);
    await FakeSocket.last.open();
    expect(FakeSocket.last.json()[0]).not.toHaveProperty("private_key");
    setup({ unlock, attach: true }).connection.start();
    await settle();
    expect(unlock).toHaveBeenCalledTimes(1);
  });

  it("explains an error before the start and stays there", async () => {
    const { connection } = setup();
    connection.start();
    await FakeSocket.last.open();
    FakeSocket.last.say({ type: "error", message: "ssh-keyscan failed for web-1:22: getaddrinfo web-1: Name or service not known" });
    FakeSocket.last.break();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.state).toEqual({ status: "failed", error: "Portal can't find web-1. Check the host name.", key: undefined });
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("asks about the host key and passes on the answer", async () => {
    const { connection } = setup();
    connection.start();
    await FakeSocket.last.open();
    FakeSocket.last.say({ type: "host_key_verification", host: "web-1", port: 22, fingerprint: "SHA256:new", key_type: "ssh-ed25519", old_fingerprint: "SHA256:old" });
    expect(connection.state).toMatchObject({ status: "verify", question: { fingerprint: "SHA256:new", old_fingerprint: "SHA256:old" } });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(connection.state.status).toBe("verify");
    connection.answerHostKey(true);
    expect(FakeSocket.last.of("host_key_response")).toEqual([{ type: "host_key_response", accepted: true }]);
  });

  it("asks the server first when an earlier attempt may have got through", async () => {
    const { connection, server, status } = setup();
    connection.start();
    await FakeSocket.last.open();
    FakeSocket.last.break();
    expect(status()).toBe("reconnecting");
    server.session = { active: false };
    server.log = "bye";
    await vi.advanceTimersByTimeAsync(1000);
    expect(connection.state).toEqual({ status: "ended", gone: false });
  });

  it("asks the server first when the terminal was opened before", async () => {
    const all = setup({ unsure: true });
    all.server.log = "work\r\n";
    all.connection.start();
    await settle();
    await FakeSocket.last.open();
    FakeSocket.last.say({ type: "started", session_id: "x" });
    expect(all.screen.shown).toBe("work\r\n");
    expect(FakeSocket.last.json()[0]).toMatchObject({ attach_only: true });
    // The server never heard of it: then this is the first start after all.
    const other = setup({ unsure: true });
    other.server.session = undefined;
    other.connection.start();
    await settle();
    await FakeSocket.last.open();
    FakeSocket.last.say({ type: "started", session_id: "x" });
    expect(FakeSocket.last.json()[0]).not.toHaveProperty("attach_only");
  });

  it("waits as long for the start after a late answer about the host key", async () => {
    const { connection, status } = setup();
    connection.start();
    await FakeSocket.last.open();
    FakeSocket.last.say({ type: "host_key_verification", host: "web-1", port: 22, fingerprint: "SHA256:new", key_type: "ssh-ed25519" });
    await vi.advanceTimersByTimeAsync(19_000);
    connection.answerHostKey(true);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(status()).toBe("connecting");
    await vi.advanceTimersByTimeAsync(1000);
    expect(status()).toBe("reconnecting");
  });

  it("gives up on an attempt that gets no answer", async () => {
    const { connection } = setup();
    connection.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(connection.state.status).toBe("reconnecting");
  });
});

describe("output", () => {
  it("acknowledges processed bytes in batches only", async () => {
    const { screen } = await connected();
    screen.late = [];
    const chunk = "x".repeat(16 * 1024);
    for (let i = 0; i < 5; i++) FakeSocket.last.print(chunk);
    FakeSocket.last.print("$ ");
    expect(FakeSocket.last.of("ack")).toEqual([]);
    screen.late.forEach((done) => done());
    expect(FakeSocket.last.of("ack")).toEqual([{ type: "ack", bytes: 64 * 1024 }]);
  });

  it("does not report bytes of an old connection on a new one", async () => {
    const { connection, screen, server } = await connected();
    screen.late = [];
    server.log = "y".repeat(80_000);
    FakeSocket.last.print(server.log);
    connection.reconnect();
    await settle();
    await FakeSocket.last.open();
    screen.late.forEach((done) => done());
    expect(FakeSocket.last.of("ack")).toEqual([]);
  });

  it("ends when the shell ends, without dtach's farewell", async () => {
    const { connection, screen } = await connected();
    FakeSocket.last.print(`${DTACH_CLEAR}logout\r\n\x1b[999H\r\n[EOF - dtach terminating]\r\n\x1b[?25h`);
    FakeSocket.last.say({ type: "closed" });
    FakeSocket.last.break();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(screen.shown).toBe("logout\r\n");
    expect(connection.state).toEqual({ status: "ended", gone: false });
    expect(FakeSocket.all).toHaveLength(1);
  });
});

describe("attaching", () => {
  it("shows the history, attaches and drops dtach's clear", async () => {
    const { screen } = await connected({ attach: true, output: async () => bytes("old output\r\n$ ") });
    FakeSocket.last.print(DTACH_CLEAR.slice(0, 2));
    FakeSocket.last.print(DTACH_CLEAR.slice(2) + "ls\r\n");
    await settle();
    expect(screen).toMatchObject({ shown: "old output\r\n$ ls\r\n", resets: 1 });
    expect(FakeSocket.last.json()[0]).toMatchObject({ session_id: expect.any(String) });
  });

  it("shows an ended session read-only and starts nothing", async () => {
    const { connection, screen, server } = setup({ attach: true });
    server.session = { active: false };
    server.log = "last words\r\n";
    connection.start();
    await settle();
    await FakeSocket.last.open();
    expect(connection.state).toEqual({ status: "ended", gone: false });
    expect(screen.shown).toBe("last words\r\n");
    expect(FakeSocket.last.sent).toEqual([]);
  });

  it("never starts a session again that the server forgot", async () => {
    const { connection, server, screen } = await connected();
    FakeSocket.last.print("work\r\n");
    server.session = undefined;
    FakeSocket.last.break();
    await vi.advanceTimersByTimeAsync(1000);
    await FakeSocket.last.open();
    expect(connection.state).toEqual({ status: "ended", gone: true });
    expect(screen.shown).toBe("work\r\n");
    expect(FakeSocket.last.sent).toEqual([]);
  });

  it("adds only what was missed after a dropped connection", async () => {
    const { connection, server, screen } = await connected();
    FakeSocket.last.print(`${DTACH_CLEAR}one\r\ntwo\r\n`);
    server.log = "one\r\ntwo\r\nthree\r\n";
    FakeSocket.last.break();
    await vi.advanceTimersByTimeAsync(1000);
    await FakeSocket.last.open();
    // More was printed between reading the log and attaching, and the log already has the first live line.
    server.log += "four\r\nfive\r\n";
    FakeSocket.last.say({ type: "started", session_id: "x" });
    FakeSocket.last.print(`${DTACH_CLEAR}five\r\nsix\r\n`);
    await settle();
    expect(connection.state.status).toBe("connected");
    expect(screen).toMatchObject({ shown: "one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\n", resets: 0 });
  });

  it("shows nothing twice when the log is ahead of the live output", async () => {
    const { connection, server, screen } = setup({ attach: true });
    server.log = "1\r\n2\r\n";
    connection.start();
    await settle();
    await FakeSocket.last.open();
    // The server reads the log while the lines 4 and 5 are still on their way.
    server.log += "3\r\n4\r\n5\r\n";
    FakeSocket.last.say({ type: "started", session_id: "x" });
    FakeSocket.last.print(`${DTACH_CLEAR}4\r\n`);
    await settle();
    FakeSocket.last.print("5\r\n");
    FakeSocket.last.print("6\r\n");
    expect(screen.shown).toBe("1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n");
  });

  it("joins the log and the live output wherever the server reads the log, and counts every byte once", async () => {
    const line = (n: number) => `line ${n} ${"x".repeat(n % 7)}\r\n`;
    const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, at) => line(from + at)).join("");
    for (const [attached, read] of [[20, 20], [20, 25], [25, 20], [20, 40], [25, 41], [5, 60]] as const) {
      const all = setup({ attach: true });
      all.server.log = lines(0, 5);
      all.connection.start();
      await settle();
      await FakeSocket.last.open();
      const socket = FakeSocket.last;
      let received = 0;
      const print = (text: string) => { received += bytes(text).length; socket.print(text); };
      all.server.log = lines(0, read);
      socket.say({ type: "started", session_id: "x" });
      print(DTACH_CLEAR);
      for (let n = attached; n < 60; n++) {
        if (n === attached + 3) await settle();
        print(line(n));
      }
      await vi.advanceTimersByTimeAsync(3000);
      // A log that stops before the first live line leaves a hole, but nothing double or out of order.
      expect(all.screen.shown, `${attached} ${read}`).toBe(lines(0, Math.min(attached, read)) + lines(attached, 60));
      print("y".repeat(200_000));
      expect(socket.acknowledged()).toBe(received);
      all.connection.close();
    }
  });

  it("does not hold back output for long that only looks like the log", async () => {
    const { server, screen, connection } = setup({ attach: true });
    server.log = "$ ";
    connection.start();
    await settle();
    await FakeSocket.last.open();
    server.log += "hello world\r\n$ ";
    FakeSocket.last.say({ type: "started", session_id: "x" });
    FakeSocket.last.print(DTACH_CLEAR);
    await settle();
    FakeSocket.last.print("l");
    await vi.advanceTimersByTimeAsync(1000);
    expect(screen.shown).toBe("$ hello world\r\n$ l");
    FakeSocket.last.print("o");
    expect(screen.shown).toBe("$ hello world\r\n$ lo");
  });

  it("shows the last output of a session that ends while the log is read", async () => {
    let answer = (_: Uint8Array) => {}, reads = 0;
    const { screen, connection, states } = setup({ attach: true, output: () => (reads++ ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve(bytes("$ "))) });
    connection.start();
    await settle();
    await FakeSocket.last.open();
    FakeSocket.last.say({ type: "started", session_id: "x" });
    FakeSocket.last.print(`${DTACH_CLEAR}last words\r\n`);
    FakeSocket.last.say({ type: "closed" });
    FakeSocket.last.break();
    answer(bytes("$ exit\r\nlast words\r\n"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(screen.shown).toBe("$ exit\r\nlast words\r\n");
    expect(states.map((state) => state.status)).toEqual(["connecting", "connected", "ended"]);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("only attaches, so a session that ended just now is not started again", async () => {
    const { server, connection, status } = setup({ attach: true });
    connection.start();
    await vi.advanceTimersByTimeAsync(5000);
    server.session = { active: false };
    await FakeSocket.last.open();
    expect(FakeSocket.last.json()[0]).toMatchObject({ attach_only: true });
    FakeSocket.last.say({ type: "error", message: "this session has ended" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(status()).toBe("ended");
  });

  it("makes a full-screen program draw again when the size is the same", async () => {
    const { screen, connection } = setup({ attach: true, output: async () => bytes("\x1b[?1049hvim") });
    screen.full = true;
    connection.start();
    await settle();
    await FakeSocket.last.open();
    FakeSocket.last.say({ type: "started", session_id: "x" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeSocket.last.of("resize").map((size) => size.rows)).toEqual([23, 24]);
  });
});

describe("a session that exists", () => {
  /** Reconnects `times` times, and every time the server refuses with this error. */
  async function refuse(times: number, message: string) {
    for (let i = 0; i < times; i++) {
      await vi.advanceTimersByTimeAsync(20_000);
      await FakeSocket.last.open();
      FakeSocket.last.say({ type: "error", message });
      FakeSocket.last.break();
    }
  }

  it("is tried again after an error, and says why after a few times", async () => {
    const { connection, states } = await connected();
    FakeSocket.last.break();
    await refuse(1, "ssh-keyscan failed for web-1:22: ");
    expect(connection.state).toEqual({ status: "reconnecting", error: undefined });
    await refuse(2, "ssh-keyscan failed for web-1:22: ");
    expect(connection.state).toEqual({ status: "reconnecting", error: "web-1 does not answer on port 22. Check that it is on and that Portal can reach it." });
    await vi.advanceTimersByTimeAsync(20_000);
    await FakeSocket.last.open();
    FakeSocket.last.say({ type: "started", session_id: "x" });
    expect(connection.state).toEqual({ status: "connected" });
    expect(states.map((state) => state.status)).not.toContain("failed");
    // The next trouble starts without the old reason.
    FakeSocket.last.break();
    expect(connection.state).toEqual({ status: "reconnecting", error: undefined });
  });

  it("is tried again right after a reload too, and when a lost answer hid the start", async () => {
    const reloaded = setup({ attach: true });
    reloaded.connection.start();
    await refuse(1, "ssh-keyscan failed for web-1:22: ");
    expect(reloaded.status()).toBe("reconnecting");
    reloaded.connection.close();
    const unsure = setup();
    unsure.connection.start();
    await FakeSocket.last.open();
    FakeSocket.last.break();
    await refuse(1, "ssh-keyscan failed for web-1:22: ");
    expect(unsure.status()).toBe("reconnecting");
  });

  it("does not ask about the host key again after a no", async () => {
    const { connection } = await connected({ attach: true });
    FakeSocket.last.break();
    await refuse(1, "host key rejected by user");
    expect(connection.state).toMatchObject({ status: "failed", error: expect.stringContaining("did not trust") });
    const tries = FakeSocket.all.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.all).toHaveLength(tries);
  });

  it("says why when the server itself can't be reached", async () => {
    const { connection } = await connected({ session: async () => { throw new Error("Can't reach Portal."); } });
    FakeSocket.last.break();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connection.state).toEqual({ status: "reconnecting", error: "Can't reach Portal." });
  });

  it("is never started again by its tab, and the tab stays saved", () => {
    const tab = (id: string, attach: boolean) => ({ id, name: id, target: { hostname: "web-1", port: 22, username: "john" }, attach });
    const saved = () => (JSON.parse(sessionStorage.getItem("portal.tabs")!) as { id: string }[]).map(({ id }) => id);
    openTab(tab("new", false));
    openTab(tab("known", true));
    updateTab("new", { status: "failed", error: "no" });
    expect(tabs[0]!.attach).toBe(false);
    expect(saved()).toEqual(["known"]);
    updateTab("new", { status: "connected" });
    expect(tabs[0]!.attach).toBe(true);
    for (const id of ["new", "known"]) updateTab(id, { status: "failed", error: "no" });
    expect(saved()).toEqual(["new", "known"]);
  });
});

describe("staying connected", () => {
  it("backs off from half a second to fifteen seconds", () => {
    expect(backoff(0, 0.5)).toBe(500);
    expect(backoff(1, 0)).toBe(750);
    expect(backoff(1, 1)).toBe(1250);
    expect(backoff(20, 0.5)).toBe(15_000);
  });

  it("reconnects at once when the browser is back", async () => {
    const { connection, status } = await connected();
    for (let i = 0; i < 6; i++) { FakeSocket.last.break(); await vi.advanceTimersByTimeAsync(20_000); }
    FakeSocket.last.break();
    const tries = FakeSocket.all.length;
    connection.wake();
    expect(FakeSocket.all).toHaveLength(tries + 1);
    expect(status()).toBe("reconnecting");
  });

  it("does not type into the void, but typing brings the next attempt forward", async () => {
    const { connection } = await connected();
    connection.send("ls\r");
    expect(FakeSocket.last.typed()).toBe("ls\r");
    for (let i = 0; i < 5; i++) { FakeSocket.last.break(); await vi.advanceTimersByTimeAsync(10_500); }
    FakeSocket.last.break();
    const tries = FakeSocket.all.length;
    await vi.advanceTimersByTimeAsync(1500);
    connection.send("x");
    expect(FakeSocket.all).toHaveLength(tries + 1);
    expect(FakeSocket.last.sent).toEqual([]);
  });

  it("sends the size once, and only when it changed", async () => {
    const { connection, screen } = await connected();
    connection.resized();
    await vi.advanceTimersByTimeAsync(100);
    for (const cols of [90, 100, 110]) { screen.size = { cols, rows: 24 }; connection.resized(); await vi.advanceTimersByTimeAsync(20); }
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeSocket.last.of("resize")).toEqual([{ type: "resize", cols: 110, rows: 24 }]);
  });

  it("takes the size back from another device, when there was time to use one", async () => {
    const { connection } = await connected();
    const back = async (after: number) => {
      await vi.advanceTimersByTimeAsync(after);
      connection.front();
      FakeSocket.last.say({ type: "pong" });
      return FakeSocket.last.of("resize");
    };
    expect(await back(10_000)).toEqual([]);
    // Both in one go: then the program behind them hears one change at most.
    expect(await back(10_000)).toEqual([{ type: "resize", cols: 80, rows: 23 }, { type: "resize", cols: 80, rows: 24 }]);
    expect(await back(0)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(20_000);
    connection.send("x");
    expect(await back(10_000)).toHaveLength(2);
    expect(await back(10_000)).toHaveLength(4);
  });

  it("notices a connection that died while the computer slept", async () => {
    const { connection, status } = await connected();
    connection.beat();
    vi.setSystemTime(Date.now() + 3_600_000);
    connection.beat();
    expect(FakeSocket.last.of("ping")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(status()).toBe("reconnecting");
  });

  it("keeps a quiet connection that answers", async () => {
    const { connection, status } = await connected();
    let answered = 0;
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(5000);
      connection.beat();
      if (FakeSocket.last.of("ping").length > answered) { answered++; FakeSocket.last.say({ type: "pong" }); }
    }
    expect(status()).toBe("connected");
    expect(FakeSocket.all).toHaveLength(1);
    expect(answered).toBeGreaterThan(0);
    expect(answered).toBeLessThan(5);
  });

  it("leaves a slow upload alone while it moves, and not when it stands still", async () => {
    const { connection, status } = await connected();
    const done = vi.fn(), lost = vi.fn(), socket = FakeSocket.last;
    connection.upload("a.png", "A".repeat(1000), () => {}).then(done, lost);
    socket.bufferedAmount = 27_000_000;
    // At 5 Mbit/s, with a key pressed now and then. No answer gets through: the server is still reading.
    while (socket.bufferedAmount > 0) {
      await vi.advanceTimersByTimeAsync(500);
      socket.bufferedAmount = Math.max(0, socket.bufferedAmount - 312_500);
      if (socket.bufferedAmount % 10 === 0) connection.send("x");
      if (Date.now() % 2500 < 500) connection.beat();
      connection.wake();
    }
    expect(status()).toBe("connected");
    socket.say({ type: "upload_file_result", request_id: socket.of("upload_file")[0]!.request_id, path: "/tmp/a.png" });
    await settle();
    expect(done).toHaveBeenCalledWith("/tmp/a.png");
    connection.upload("b.png", "A".repeat(1000), () => {}).catch(lost);
    socket.bufferedAmount = 27_000_000;
    for (let i = 0; i < 24; i++) { await vi.advanceTimersByTimeAsync(2500); connection.beat(); }
    expect(lost).toHaveBeenCalled();
    expect(status()).toBe("reconnecting");
  });

  it("uploads an image and reports a lost connection", async () => {
    const { connection } = await connected();
    const first = connection.upload("portal-paste-1.png", "AAAA", () => {});
    const [request] = FakeSocket.last.of("upload_file");
    expect(request).toMatchObject({ filename: "portal-paste-1.png", contents_base64: "AAAA" });
    FakeSocket.last.say({ type: "upload_file_result", request_id: request!.request_id, path: "/tmp/a.png" });
    await expect(first).resolves.toBe("/tmp/a.png");
    const second = connection.upload("portal-paste-2.png", "AAAA", () => {});
    FakeSocket.last.break();
    await expect(second).rejects.toThrow("lost");
  });
});

describe("joining output", () => {
  it("finds where the log goes on", () => {
    expect(endOf(bytes("b\n"), bytes("a\nb\nc\n"))).toBe(4);
    expect(endOf(bytes("a"), bytes("a.a."))).toBe(3);
    expect(endOf(bytes("z"), bytes("abc"))).toBe(-1);
    expect(endOf(bytes("abc"), bytes("bc"))).toBe(-1);
    expect(endOf(bytes(""), bytes("abc"))).toBe(-1);
  });

  it("finds the longest overlap, and where all of it is in there", () => {
    for (const [log, live, tail, at] of [
      ["abcab", "abx", 2, -1], ["aaaa", "aaab", 3, -1], ["abab", "ababab", 4, -1], ["xyz", "abc", 0, -1], ["", "a", 0, -1], ["ab", "", 0, 0],
      ["xabcab", "ab", 2, 1], ["xabcy", "abc", 0, 1], ["aabaabaaab", "aabaaa", 3, 3],
    ] as const) {
      expect(align(bytes(log), bytes(live)), `${log} ${live}`).toEqual({ at, tail });
    }
  });

  it("remembers only the end", () => {
    const tail = new Tail(4);
    for (const part of ["abc", "def", "g"]) tail.push(bytes(part));
    expect(text(tail.bytes())).toBe("defg");
    expect(tail.endIn(bytes("defg.defg."))).toBe(9);
    tail.clear();
    tail.push(bytes("$ "));
    expect(tail.endIn(bytes("$ make\r\n$ "))).toBe(2);
  });
});

it("explains the usual failures", () => {
  const target = { hostname: "db", port: 2222 };
  expect(explain("ssh-keyscan failed for db:2222: ", target)).toBe("db does not answer on port 2222. Check that it is on and that Portal can reach it.");
  expect(explain("target host 'db' is not allowed by PORTAL_ALLOWED_TARGETS", target)).toContain("not allowed to connect to db");
  expect(explain("host key rejected by user", target)).toContain("did not trust");
  expect(explain("something new", target)).toBe("Something new");
});
