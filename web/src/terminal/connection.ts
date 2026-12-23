import type { TerminalServerMessage } from "../api/types";
import { align, concat, Tail } from "./bytes";

// One terminal WebSocket and everything needed to keep it alive: start or attach,
// flow control, reconnect. No UI and no browser globals beyond the socket it is given.

export interface Size { cols: number; rows: number }
export type HostKeyQuestion = Omit<Extract<TerminalServerMessage, { type: "host_key_verification" }>, "type">;
export type ConnectionState =
  | { status: "connecting" }
  | { status: "verify"; question: HostKeyQuestion }
  | { status: "connected" }
  /** error: what keeps going wrong, after a few attempts. */
  | { status: "reconnecting"; error?: string }
  /** gone: the server no longer knows the session, for example after a restart. */
  | { status: "ended"; gone: boolean }
  /** key: the vault key could not be used; the session can start without it. */
  | { status: "failed"; error: string; key?: boolean };

export interface Screen {
  size(): Size;
  /** Live output. Call `done` once it is processed. */
  write(data: Uint8Array, done: () => void): void;
  /** Output from the past: the terminal must not answer the questions in it. `fresh` starts from an empty terminal, `cut`: there was more before it. */
  restore(data: Uint8Array, fresh: boolean, cut: boolean): Promise<void>;
  /** A program draws the whole screen itself (alternate buffer). */
  fullScreen(): boolean;
}

export interface ConnectionOptions {
  id: string;
  target: { hostname: string; port: number; username: string };
  /** The session exists on the server already. */
  attach: boolean;
  /** An earlier terminal may have started the session: ask the server first. */
  unsure?: boolean;
  /** The server does not know the system of this host yet. */
  detectOs(): boolean;
  screen: Screen;
  socket(): WebSocket;
  /** What the server knows about the session; undefined when it does not know it. */
  session(): Promise<{ active: boolean } | undefined>;
  /** The last output of the session, empty when the server keeps none. */
  output(bytes: number): Promise<Uint8Array>;
  /** Asks for the passkey when the vault is not open yet. The server only waits seconds for a start, so this comes first. */
  unlock?(): Promise<void>;
  /** Decrypts the key to sign in with. Its result goes into the start message and nowhere else. */
  privateKey?(): Promise<string>;
  onState(state: ConnectionState): void;
}

const HISTORY = 512 * 1024;
/** There was more before it. The server cuts at a line. */
const isCut = (log: Uint8Array): boolean => log.length > HISTORY - 8192;
const CATCH_UP = 64 * 1024;
const ACK = 64 * 1024;
/** Longest silence while connecting. The server itself gives a host 5 seconds to show its key. */
const PATIENCE = 20_000;
/** An answer waits behind an image that is on its way, also in the buffers of the network. */
const UPLOAD_PATIENCE = 15_000;
/** How far the live output may lag behind the log when both are joined. */
const LAG = 1000;
/** Another device cannot have taken the session sooner than this after its last use here. */
const AWAY = 15_000;
/** Attempts that fail before the reason is shown. */
const TRIES = 3;
const CLEAR = "\x1b[H\x1b[J";
const DTACH_END = "\x1b[999H\r\n[EOF - dtach terminating]\r\n\x1b[?25h";
const UNANSWERED = /host key rejected|waiting for host key response/i;
const NOTHING = new Uint8Array();
const encoder = new TextEncoder();

/** 0.5 s, 1 s, 2 s … 15 s, each a quarter more or less. */
export const backoff = (attempt: number, random = Math.random()): number =>
  Math.min(15_000, 500 * 2 ** attempt) * (0.75 + random / 2);

/** The server's error as something to act on. */
export function explain(message: string, target: { hostname: string; port: number }): string {
  const { hostname, port } = target;
  if (/host key rejected/i.test(message)) return "You did not trust the key of this server, so nothing was sent to it.";
  if (/waiting for host key response/i.test(message)) return "The question about the server's key was not answered within a minute.";
  if (/not known|no address associated|name resolution|getaddrinfo|nodename nor servname/i.test(message)) return `Portal can't find ${hostname}. Check the host name.`;
  if (/refused/i.test(message)) return `${hostname} refused the connection on port ${port}. Check the port and that SSH runs there.`;
  if (/ALLOWED_TARGETS|is not allowed/i.test(message)) return `Portal is not allowed to connect to ${hostname}. The PORTAL_ALLOWED_TARGETS setting on the server decides that.`;
  if (/keyscan|no usable host keys|timed out|no route|unreachable/i.test(message)) return `${hostname} does not answer on port ${port}. Check that it is on and that Portal can reach it.`;
  if (/invalid target/i.test(message)) return "The host name, port or user name is not valid.";
  if (/shutting down/i.test(message)) return "Portal is restarting. Try again in a moment.";
  return message ? message[0]!.toUpperCase() + message.slice(1) : "Portal could not start the session.";
}

export class Connection {
  state: ConnectionState = { status: "connecting" };
  private socket?: WebSocket;
  /** Raised by every new attempt; older attempts notice and stop. */
  private run = 0;
  private attempt = 0;
  /** Failed attempts since the last connection, and the last reason given for one. */
  private failures = 0;
  private reason?: string;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private patienceTimer?: ReturnType<typeof setTimeout>;
  private resizeTimer?: ReturnType<typeof setTimeout>;
  private probeTimer?: ReturnType<typeof setTimeout>;
  private sentSize?: Size;
  private sizedAt = 0;
  private unacknowledged = 0;
  /** The session has been seen running, so it must never be started again. */
  private existed: boolean;
  /** An attempt failed half-way: the server may or may not have started the session. */
  private unsure: boolean;
  private started = false;
  /** The server said that the session has ended; its last output may still wait to be shown. */
  private over = false;
  private withoutKey = false;
  /** Bytes of dtach's "clear the screen" still to remove from the live output. */
  private skip = 0;
  /** Live output waiting until the gap before it is filled. */
  private held?: Uint8Array[];
  /** What the log has after the last output shown. */
  private gap?: Uint8Array;
  private readonly seen = new Tail();
  private lastTry = 0;
  private lastHeard = 0;
  private lastSent = 0;
  private lastBeat = 0;
  private readonly uploads = new Map<string, { resolve(path: string): void; reject(error: Error): void }>();
  private readonly installs = new Map<string, { publicKey: string; resolve(): void; reject(error: Error): void }>();
  private watched = false;

  constructor(private readonly options: ConnectionOptions) {
    this.existed = options.attach;
    this.unsure = Boolean(options.unsure);
  }

  start(): void { void this.connect(); }

  /** Start over after a failure. */
  retry(withoutKey = false): void {
    this.withoutKey = withoutKey;
    this.attempt = 0;
    void this.connect();
  }

  /** Drop the connection, if any, and attach again now. */
  reconnect(): void {
    this.attempt = 0;
    void this.connect();
  }

  close(): void { this.stop("The connection was lost before the key was on the host."); }

  /** For good. A connection that only starts over takes the keys along that wait for a sign-in. */
  private stop(reason: string): void {
    this.letGo();
    for (const install of this.installs.values()) install.reject(new Error(reason));
    this.installs.clear();
  }

  private letGo(): void {
    this.run++;
    this.drop();
  }

  /** Typed input. While there is no connection it goes nowhere, but typing brings the next attempt forward. */
  send(data: string | Uint8Array<ArrayBuffer>): void {
    if (!this.started) {
      if (this.retryTimer !== undefined && Date.now() - this.lastTry > 1000) void this.connect();
      return;
    }
    this.lastSent = Date.now();
    this.socket!.send(typeof data === "string" ? encoder.encode(data) : data);
  }

  answerHostKey(accepted: boolean): void {
    if (this.state.status !== "verify") return;
    this.message({ type: "host_key_response", accepted });
    this.set({ status: "connecting" });
    this.expectAnswer();
  }

  /** The terminal has a new size. The program behind it only hears the last of a quick series. */
  resized(): void {
    clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => this.sendSize(this.options.screen.size()), 80);
  }

  /**
   * Make a full-screen program draw everything again. Programs only do that when the size
   * really changes (the kernel sends no signal otherwise), so it is one row shorter for a moment.
   */
  redraw(): void {
    const { cols, rows } = this.options.screen.size();
    if (rows < 3) return;
    clearTimeout(this.resizeTimer);
    this.sendSize({ cols, rows: rows - 1 });
    this.resizeTimer = setTimeout(() => this.sendSize(this.options.screen.size()), 120);
  }

  /**
   * The terminal is back in front. Another device may have attached in the meantime, and a session
   * keeps the size it heard last. One row less and straight back makes dtach repeat this size. The
   * program behind it mostly hears nothing when it has that size already, and else draws twice.
   */
  front(): void {
    this.wake();
    const { cols, rows } = this.options.screen.size();
    if (rows < 3 || Date.now() - Math.max(this.sizedAt, this.lastSent) < AWAY) return;
    this.sendSize({ cols, rows: rows - 1 });
    this.sendSize({ cols, rows });
  }

  /** The browser is back: from sleep, from the background or online again. */
  wake(): void {
    if (this.retryTimer !== undefined) { this.attempt = 0; void this.connect(); }
    else if (this.started && Date.now() - this.lastHeard > 10_000) this.probe(2500);
  }

  /** Call every few seconds for the terminal in front. Notices sleep and connections that died silently. */
  beat(): void {
    const now = Date.now(), gap = now - this.lastBeat;
    this.lastBeat = now;
    if (!this.started) return;
    if (gap > 30_000) this.front();
    else if (this.lastSent > this.lastHeard && now - this.lastSent > 3000) this.probe(3500);
    else if (now - this.lastHeard > 30_000) this.probe(5000);
  }

  /** Store an image on the host. Resolves with its path there. `progress` gets the part sent, 0 to 1. */
  upload(filename: string, base64: string, progress: (part: number) => void): Promise<string> {
    const socket = this.socket;
    if (!this.started || !socket) return Promise.reject(new Error("The terminal is not connected."));
    const id = crypto.randomUUID();
    return new Promise<string>((resolve, reject) => {
      this.uploads.set(id, { resolve, reject });
      // Built by hand: base64 needs no escaping and this can be tens of megabytes.
      socket.send(`{"type":"upload_file","request_id":"${id}","filename":"${filename}","contents_base64":"${base64}"}`);
      let left = socket.bufferedAmount;
      const watch = setInterval(() => {
        if (!this.uploads.has(id)) return clearInterval(watch);
        // No answer can overtake the image. As long as it moves, somebody is there.
        if (socket.bufferedAmount < left) this.lastHeard = Date.now();
        left = socket.bufferedAmount;
        progress(1 - Math.min(1, left / base64.length));
      }, 100);
    });
  }

  /**
   * Let the host accept this key from now on. The server waits until the sign-in is done, so this can take
   * minutes. It stops waiting when the connection is gone, and a phone drops that as soon as its owner looks
   * a password up in another app. So a new connection asks again; a key that is there is not added twice.
   */
  installKey(publicKey: string): Promise<void> {
    if (!this.started) return Promise.reject(new Error("The terminal is not connected."));
    const id = crypto.randomUUID();
    return new Promise<void>((resolve, reject) => {
      this.installs.set(id, { publicKey, resolve, reject });
      this.askToInstall(id, publicKey);
    });
  }

  private askToInstall(id: string, publicKey: string): void {
    this.message({ type: "install_key", request_id: id, public_key: publicKey });
  }

  /** Whether the owner is looking at this terminal. The server alerts them about the others. */
  watch(visible: boolean): void {
    if (this.watched === visible) return;
    this.watched = visible;
    if (this.started) this.message({ type: "watching", visible });
  }

  private set(state: ConnectionState): void {
    this.state = state;
    this.options.onState(state);
  }

  private message(body: object): void {
    if (this.socket?.readyState === 1) this.socket.send(JSON.stringify(body));
  }

  private sendSize(size: Size): void {
    if (!this.started || (this.sentSize?.cols === size.cols && this.sentSize.rows === size.rows)) return;
    this.sentSize = size;
    this.sizedAt = Date.now();
    this.message({ type: "resize", ...size });
  }

  /** Let go of the socket and everything that belongs to it. */
  private drop(): void {
    clearTimeout(this.retryTimer);
    clearTimeout(this.resizeTimer);
    clearTimeout(this.probeTimer);
    clearTimeout(this.patienceTimer);
    this.retryTimer = this.probeTimer = undefined;
    this.started = this.over = false;
    this.held = this.gap = undefined;
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = null;
      socket.close();
    }
    for (const upload of this.uploads.values()) upload.reject(new Error("The connection was lost during the upload."));
    this.uploads.clear();
  }

  private fail(error: string, key?: boolean): void {
    this.close();
    this.set({ status: "failed", error, key });
  }

  private end(gone: boolean): void {
    this.stop("The session ended before the key was on the host.");
    this.set({ status: "ended", gone });
  }

  private retryLater(reason = this.reason): void {
    if (!this.started) this.failures++;
    this.letGo();
    this.unsure = true;
    this.reason = reason;
    const error = this.failures < TRIES ? undefined : reason;
    if (this.state.status !== "reconnecting" || this.state.error !== error) this.set({ status: "reconnecting", error });
    this.retryTimer = setTimeout(() => void this.connect(), backoff(this.attempt++));
  }

  /** Give this attempt up when the server stays silent. */
  private expectAnswer(): void {
    clearTimeout(this.patienceTimer);
    this.patienceTimer = setTimeout(() => this.retryLater(), PATIENCE);
  }

  private async connect(): Promise<void> {
    this.letGo();
    const run = this.run, current = () => run === this.run;
    const { options } = this;
    this.lastTry = Date.now();
    if (this.state.status !== "reconnecting") this.set({ status: this.state.status === "connected" ? "reconnecting" : "connecting" });

    if (options.unlock && !this.existed && !this.unsure && !this.withoutKey) {
      try {
        await options.unlock();
      } catch (error) {
        if (current()) this.fail(error instanceof Error ? error.message : String(error), true);
      }
      if (!current()) return;
    }

    // Opened first: signing in to the socket and reading the history take equally long.
    const socket = this.socket = options.socket();
    socket.binaryType = "arraybuffer";
    const opened = new Promise<void>((resolve) => { socket.onopen = () => resolve(); });
    socket.onclose = () => { if (current() && !this.over) this.retryLater(); };
    this.expectAnswer();

    let attach = false, history: Uint8Array | undefined;
    try {
      if (this.existed || this.unsure) {
        const early = this.existed ? options.output(HISTORY) : undefined;
        early?.catch(() => {});
        const session = await options.session();
        const output = session && await (early ?? options.output(HISTORY));
        if (!current()) return;
        // A start request for an ended session would start a new shell.
        if (session ? !session.active : this.existed) {
          if (session && output?.length) await this.restore(output);
          if (current()) this.end(!session);
          return;
        }
        if (session) {
          attach = this.existed = true;
          history = output;
        }
      }
    } catch (error) {
      if (current()) this.retryLater(error instanceof Error ? error.message : undefined);
      return;
    }
    const restored = history?.length ? await this.restore(history) : "nothing";
    if (!current()) return;

    let key: string | undefined;
    if (!attach && !this.withoutKey && options.privateKey) {
      try {
        key = await options.privateKey();
      } catch (error) {
        if (current()) this.fail(error instanceof Error ? error.message : String(error), true);
        return;
      }
    }
    await opened;
    if (!current()) return;

    this.unacknowledged = 0;
    this.skip = attach && restored === "nothing" ? 0 : CLEAR.length;
    const begin = () => {
      if (!attach) return;
      if (restored !== "nothing") void this.catchUp();
      // The log can start after the program last drew the whole screen.
      const cut = history !== undefined && isCut(history);
      // dtach must have attached before it passes on a size change.
      if (restored !== "rest" && (restored === "nothing" || cut || options.screen.fullScreen())) this.later(150, () => this.redraw());
    };
    socket.onmessage = (event) => { if (current()) this.receive(event.data as string | ArrayBuffer, begin); };
    const { hostname, port, username } = options.target;
    this.sentSize = options.screen.size();
    socket.send(JSON.stringify({
      session_id: options.id, target_host: hostname, target_port: port, target_user: username,
      ...this.sentSize, flow_control: true,
      // The session may have ended since the server was asked. Never start a new one over it.
      ...(attach ? { attach_only: true } : {}),
      ...(options.detectOs() ? { detect_os: true } : {}),
      ...(key ? { private_key: key } : {}),
    }));
    this.sizedAt = Date.now();
    this.expectAnswer();
  }

  /** Run something later, unless this attempt is over by then. */
  private later(delay: number, action: () => void): void {
    const run = this.run;
    setTimeout(() => { if (run === this.run) action(); }, delay);
  }

  private receive(data: string | ArrayBuffer, begin: () => void): void {
    this.lastHeard = Date.now();
    if (typeof data !== "string") return this.binary(new Uint8Array(data));
    const message = JSON.parse(data) as TerminalServerMessage;
    switch (message.type) {
      case "started":
        clearTimeout(this.patienceTimer);
        this.started = this.existed = true;
        this.unsure = false;
        this.failures = 0;
        this.reason = undefined;
        this.lastBeat = this.lastHeard;
        this.set({ status: "connected" });
        this.sendSize(this.options.screen.size());
        if (this.watched) this.message({ type: "watching", visible: true });
        for (const [id, { publicKey }] of this.installs) this.askToInstall(id, publicKey);
        // Only a connection that lasts counts as one.
        this.later(10_000, () => { this.attempt = 0; });
        begin();
        break;
      case "closed":
        this.over = true;
        if (this.held) this.join();
        else this.end(false);
        break;
      case "error": {
        const reason = explain(message.message, this.options.target);
        if (/shutting down/i.test(message.message)) this.retryLater(reason);
        // After the start the server closes the socket as well, and that reconnects.
        else if (this.started) break;
        // The session is fine and whatever is wrong can pass. Only a question is not asked again by itself.
        else if (this.existed && !UNANSWERED.test(message.message)) this.retryLater(reason);
        else this.fail(reason);
        break;
      }
      case "host_key_verification": {
        const { type: _, ...question } = message;
        clearTimeout(this.patienceTimer); // The server limits the time for this one.
        this.set({ status: "verify", question });
        break;
      }
      case "upload_file_result": {
        const upload = this.uploads.get(message.request_id);
        this.uploads.delete(message.request_id);
        if (message.path) upload?.resolve(message.path);
        else upload?.reject(new Error(message.error ?? "The upload failed."));
        break;
      }
      case "install_key_result": {
        const install = this.installs.get(message.request_id);
        this.installs.delete(message.request_id);
        if (message.error === undefined) install?.resolve();
        else install?.reject(new Error(message.error));
      }
    }
  }

  private binary(frame: Uint8Array): void {
    let data = frame;
    while (this.skip && data.length) {
      if (data[0] !== CLEAR.charCodeAt(CLEAR.length - this.skip)) { this.skip = 0; break; }
      this.skip--;
      data = data.subarray(1);
    }
    if (endsWith(data, DTACH_END)) data = data.subarray(0, -DTACH_END.length);
    if (this.held && data.length) {
      this.held.push(data);
      // Its bytes are counted when they are written; the ones removed here never are.
      this.acknowledge(frame.length - data.length);
      return this.join();
    }
    this.show(data, frame.length);
  }

  private show(data: Uint8Array, received: number): void {
    if (!data.length) return this.acknowledge(received);
    const socket = this.socket;
    this.seen.push(data);
    this.options.screen.write(data, () => { if (socket === this.socket) this.acknowledge(received); });
  }

  /** The server pauses at 512 KiB, so the last bytes of a burst can stay unreported. */
  private acknowledge(bytes: number): void {
    this.unacknowledged += bytes;
    if (this.unacknowledged < ACK) return;
    this.message({ type: "ack", bytes: this.unacknowledged });
    this.unacknowledged = 0;
  }

  /** Bring the terminal up to date with the server's log: only what is new when that can be told. */
  private async restore(log: Uint8Array): Promise<"rest" | "all"> {
    const at = this.seen.endIn(log);
    if (at < 0) this.seen.clear();
    const data = at < 0 ? log : log.subarray(at);
    this.seen.push(data);
    if (data.length || at < 0) await this.options.screen.restore(data, at < 0, at < 0 && isCut(log));
    return at < 0 ? "all" : "rest";
  }

  /** Between reading the log and attaching the program may have printed more. */
  private async catchUp(): Promise<void> {
    const run = this.run;
    this.held = [];
    // A slow answer must not keep new output waiting for long.
    const log = await Promise.race([
      this.options.output(CATCH_UP).catch(() => undefined),
      new Promise<undefined>((resolve) => setTimeout(resolve, 2000)),
    ]);
    if (run !== this.run) return;
    const at = log ? this.seen.endIn(log) : -1;
    this.gap = log && at >= 0 ? log.subarray(at) : NOTHING;
    this.later(LAG, () => this.join(true));
    this.join();
  }

  /**
   * Show what was missed, then the live output. The log can be ahead: then all live output so far
   * lies somewhere inside it and the rest is on its way. Wait for that, but not after `now`.
   */
  private join(now = this.over): void {
    const { gap, held } = this;
    if (!gap || !held) return;
    const live = concat(held), { at, tail } = align(gap, live);
    if (!now && at >= 0 && at + live.length < gap.length) return;
    this.held = this.gap = undefined;
    const missed = gap.subarray(0, gap.length - tail);
    if (missed.length) {
      this.seen.push(missed);
      void this.options.screen.restore(missed, false, false);
    }
    this.show(live, live.length);
    if (this.over) this.end(false);
  }

  /** Is anybody there? A browser cannot send a WebSocket ping of its own. */
  private probe(patience: number): void {
    if (this.probeTimer !== undefined) return;
    if (this.uploads.size) patience = UPLOAD_PATIENCE;
    const asked = Date.now();
    this.message({ type: "ping" });
    this.probeTimer = setTimeout(() => {
      this.probeTimer = undefined;
      if (this.lastHeard < asked) this.reconnect();
    }, patience);
  }
}

const endsWith = (data: Uint8Array, text: string): boolean => {
  const from = data.length - text.length;
  if (from < 0 || data[data.length - 1] !== text.charCodeAt(text.length - 1)) return false;
  for (let at = 0; at < text.length; at++) if (data[from + at] !== text.charCodeAt(at)) return false;
  return true;
};
