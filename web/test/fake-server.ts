import { vi } from "vitest";
import type { Host, SyncResponse } from "../src/api/types";
import "./browser";

const at = "2026-04-25T00:00:00.123456789Z";
export const host = (n: number, patch: Partial<Host> = {}): Host => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, name: `host-${n}`, hostname: `h${n}.example.net`, port: 22, username: "john",
  protocol: "ssh", auth: { type: "public_key", key_path: null }, agent_forwarding: false,
  port_forwards: [{ id: "f1", kind: "local", bind_host: "localhost", bind_port: 80, target_host: "x", target_port: 80, enabled: true }],
  tags: ["a", "b"], created_at: at, updated_at: at, ...patch,
});

export type Handler = (method: string, path: string, body: any) => unknown;
export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** The server's end of an event stream. `mute` stops its heartbeat too, like a dead connection. */
export class FakeStream {
  static all: FakeStream[] = [];
  static get last(): FakeStream { return FakeStream.all.at(-1)!; }
  static open = (url?: string) => FakeStream.all.filter((stream) => !stream.closed && (!url || stream.url === url));
  closed = false;
  #beat = setInterval(() => this.write(":\n\n"), 15_000);
  #out!: ReadableStreamDefaultController<Uint8Array>;
  response = new Response(new ReadableStream<Uint8Array>({ start: (out) => { this.#out = out; } }));
  constructor(readonly url: string, signal?: AbortSignal | null) {
    FakeStream.all.push(this);
    signal?.addEventListener("abort", () => this.fail());
    this.#beat.unref();
  }
  mute = false;
  write(text: string): void { if (!this.closed && !this.mute) this.#out.enqueue(new TextEncoder().encode(text)); }
  say = (type: string, data: unknown): void => this.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  fail(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.#beat);
    this.#out.error(new TypeError("network error"));
  }
}

/** The server's sync v2 rules: a save needs the current revision, then every stream hears about it. */
export class FakeServer {
  #count = 0;
  /** Without the event streams. */
  requests: { method: string; path: string; body: any }[] = [];
  /** Runs before the server handles a request; may answer or throw instead of it. */
  before: Handler = () => undefined;
  /** Runs after the server handled a request; may lose the answer. */
  after: Handler = () => undefined;
  /** Other endpoints. */
  other: Handler = () => undefined;
  announce = true;
  services: any;

  constructor(hosts: Host[] = [], extra: Record<string, unknown> = {}) {
    const state = (payload: unknown) => ({ revision: this.next(), payload, tombstones: [] });
    this.services = {
      hosts: state({ hosts, groups: [] }), snippets: state({ snippets: [] }), vault: state({ keys: [] }), settings: state({}), ...extra,
    };
    vi.stubGlobal("fetch", (path: string, init: RequestInit) =>
      path.endsWith("/events") ? this.stream(path, init) : this.fetch(init.method!, path, init.body && JSON.parse(init.body as string)));
  }
  next = () => `rev-${++this.#count}`;
  get saves() { return this.requests.filter((request) => request.method === "PUT"); }
  get reads() { return this.requests.filter((request) => request.method === "GET" && request.path === "/api/sync/v2"); }
  revisions = () => Object.fromEntries(Object.entries<any>(this.services).map(([name, state]) => [name, state.revision]));
  tell = () => { for (const source of FakeStream.open("/api/sync/v2/events")) source.say("sync", { api_version: 2, services: this.revisions() }); };
  response = (): SyncResponse => structuredClone({ api_version: 2, services: this.services });

  /** Another device saves. */
  change(name: string, apply: (payload: any) => void): void {
    apply(this.services[name].payload);
    this.services[name].revision = this.next();
    if (this.announce) this.tell();
  }

  async stream(path: string, init: RequestInit): Promise<Response> {
    const early = await this.before("GET", path, undefined);
    return early instanceof Response ? early : new FakeStream(path, init.signal).response;
  }

  async fetch(method: string, path: string, body: any): Promise<Response> {
    this.requests.push({ method, path, body });
    const early = await this.before(method, path, body);
    if (early instanceof Response) return early;
    let answer: Response;
    if (path !== "/api/sync/v2") answer = ((await this.other(method, path, body)) as Response) ?? json({ error: "not found" }, 404);
    else if (method === "GET") answer = json(this.response());
    else {
      const puts = Object.entries<any>(body.services);
      if (puts.some(([name, put]) => put.expected_revision !== this.services[name].revision)) return json({ error: "revision conflict" }, 409);
      for (const [name, put] of puts) this.services[name] = { revision: this.next(), payload: put.payload, tombstones: put.tombstones };
      if (this.announce) this.tell();
      answer = json(this.response());
    }
    return ((await this.after(method, path, body)) as Response) ?? answer;
  }
}
