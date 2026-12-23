import { createStore } from "solid-js/store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./browser";
import { host } from "./fake-server";
import type { Host, VaultKey } from "../src/api/types";
import type { ToastOptions } from "../src/ui/toast";

const state = vi.hoisted(() => ({ toasts: [] as { text: string; options: any }[], overlays: [] as any[], unlock: async () => {}, part: async () => ({ public_key: "ssh-ed25519 REAL" }), refuse: undefined as Error | undefined }));
const [sync, set] = createStore<any>({ services: {} });
vi.mock("../src/data/sync", () => ({
  get sync() { return sync; },
  edit: async (_: string, apply: (draft: unknown) => void) => {
    if (state.refuse) throw state.refuse;
    const draft = structuredClone(JSON.parse(JSON.stringify(sync.services.hosts.payload)));
    apply(draft);
    set("services", "hosts", "payload", draft);
  },
}));
vi.mock("../src/vault/vault", () => ({ unlockVault: () => state.unlock(), currentSecret: () => new Uint8Array(1), vaultAccess: () => "unlocked", vaultSettled: async () => {} }));
vi.mock("../src/vault/client", () => ({ checkInWorker: async () => [true] }));
vi.mock("../src/vault/encrypt", () => ({ publicPartInWorker: () => state.part() }));
vi.mock("../src/ui/toast", () => ({ toast: (text: string, options: ToastOptions = {}) => { state.toasts.push({ text, options }); } }));
vi.mock("../src/shell/overlays", () => ({ openOverlay: (overlay: unknown) => { state.overlays.push(overlay); } }));
const { closeTab, openTab, tabs, updateTab } = await import("../src/data/tabs");
const { registerTerminal } = await import("../src/terminal/registry");
const { keyUnderway, putFromTab, putOnHost } = await import("../src/vault/putKey");

const key = { id: "k", name: "john@portal", public_key: "ssh-ed25519 EVIL", fingerprint: "SHA256:x", encryption: {} } as VaultKey;
const settle = () => new Promise((resolve) => setTimeout(resolve));
const hosts = (): Host[] => sync.services.hosts.payload.hosts;
let asked: { line: string; done: () => void; fail: (error: Error) => void }[] = [];
let forget: (() => void)[] = [];
/** The terminal of a tab, as TerminalPane makes one. */
const terminal = (id: string) => forget.push(registerTerminal(id, { installKey: (line: string) => new Promise<void>((done, fail) => { asked.push({ line, done, fail }); }) } as never));
const open = (patch: object = {}) => {
  const id = crypto.randomUUID(), of = hosts()[0]!;
  openTab({ id, hostId: of.id, name: of.name, target: { hostname: of.hostname, port: of.port, username: of.username }, attach: false, ...patch });
  terminal(id);
  return tabs.find((tab) => tab.id === id)!;
};

beforeEach(() => {
  asked = [];
  Object.assign(state, { toasts: [], overlays: [], unlock: async () => {}, part: async () => ({ public_key: "ssh-ed25519 REAL" }), refuse: undefined });
  set("services", { hosts: { payload: { hosts: [host(1, { auth: { type: "password" } })], groups: [] } }, vault: { payload: { keys: [key] } }, snippets: { payload: { snippets: [] } } });
});
afterEach(() => { for (const tab of [...tabs]) closeTab(tab.id); forget.forEach((step) => step()); forget = []; });

describe("a key that goes onto a host", () => {
  it("opens a terminal, waits for the sign-in, and is what the host signs in with from then on", async () => {
    const done = putOnHost(key, hosts()[0]!);
    await settle();
    const [tab] = tabs;
    // The owner signs in as the host was set up.
    expect(tab).toMatchObject({ hostId: hosts()[0]!.id, keyId: undefined });
    terminal(tab!.id);
    expect(keyUnderway(tab!.id)).toBe("john@portal");
    updateTab(tab!.id, { status: "verify" });
    await settle();
    expect(asked).toEqual([]);
    updateTab(tab!.id, { status: "connected" });
    await settle();
    // From the private key, not what the list says.
    expect(asked.map(({ line }) => line)).toEqual(["ssh-ed25519 REAL john@portal"]);
    expect(hosts()[0]!.auth).toEqual({ type: "password" });
    asked[0]!.done();
    await done;
    expect(keyUnderway(tab!.id)).toBeUndefined();
    expect(hosts()[0]).toMatchObject({ name: "host-1", tags: ["a", "b"], auth: { type: "public_key", vault_key_id: "k" } });
    const [{ text, options }] = state.toasts as [{ text: string; options: any }];
    expect(text).toBe("The key john@portal is on host-1. You sign in with it from now on.");
    options.action.run();
    await settle();
    expect(tabs[1]).toMatchObject({ hostId: hosts()[0]!.id, keyId: "k" });
  });

  it("is not mixed up with a terminal that opens for another host meanwhile", async () => {
    set("services", "hosts", "payload", "hosts", 1, host(2, { auth: { type: "password" } }));
    const done = putOnHost(key, hosts()[0]!);
    open({ hostId: hosts()[1]!.id, target: { hostname: "h2.example.net", port: 22, username: "john" } });
    await settle();
    expect(tabs.map((tab) => keyUnderway(tab.id))).toEqual([undefined, "john@portal"]);
    closeTab(tabs[1]!.id);
    await done;
    expect(asked).toEqual([]);
  });

  it("uses a terminal of that host that is open, and no other", async () => {
    const elsewhere = open({ target: { hostname: hosts()[0]!.hostname, port: 22, username: "root" } }), here = open();
    for (const tab of [elsewhere, here]) updateTab(tab.id, { status: "connected" });
    void putOnHost(key, hosts()[0]!);
    await settle();
    expect(tabs).toHaveLength(2);
    expect(asked).toHaveLength(1);
    expect(keyUnderway(here.id)).toBe("john@portal");
    expect(keyUnderway(elsewhere.id)).toBeUndefined();
  });

  it("changes the host that was chosen, also when the open terminal is of another one with the same address", async () => {
    set("services", "hosts", "payload", "hosts", 1, { ...host(2, { auth: { type: "password" } }), hostname: hosts()[0]!.hostname });
    updateTab(open().id, { status: "connected" });
    const done = putOnHost(key, hosts()[1]!);
    await settle();
    asked[0]!.done();
    await done;
    expect(hosts().map((item) => item.auth.type)).toEqual(["password", "public_key"]);
    expect(state.toasts[0]!.text).toBe("The key john@portal is on host-2. You sign in with it from now on.");
  });

  it("opens nothing when the passkey does not open the key", async () => {
    state.part = async () => { throw new Error("Your passkey can't open this key."); };
    await putOnHost(key, hosts()[0]!);
    expect(tabs).toHaveLength(0);
    expect(state.toasts[0]).toMatchObject({ text: "john@portal is not on host-1. Your passkey can't open this key.", options: { kind: "error" } });
    state.unlock = async () => { throw new Error("You closed the question."); };
    const tab = open();
    await putFromTab(key, tab);
    expect(asked).toEqual([]);
    expect(state.toasts[1]!.text).toBe("john@portal is not on host-1. You closed the question.");
  });

  it.each([
    ["the file can't be changed there", "The file can't be changed there."],
    ["The session ended before that.", "The session ended before that."],
  ])("says what the host said, and changes nothing: %s", async (error, shown) => {
    const tab = open();
    updateTab(tab.id, { status: "connected" });
    const done = putFromTab(key, tab);
    await settle();
    asked[0]!.fail(new Error(error));
    await done;
    expect(state.toasts[0]!.text).toBe(`john@portal is not on host-1. ${shown}`);
    expect(hosts()[0]!.auth).toEqual({ type: "password" });
    expect(keyUnderway(tab.id)).toBeUndefined();
  });

  it.each([["ended", /ended before that/], ["closed", /was closed before that/]] as const)("stops when the terminal has %s before the sign-in", async (how, why) => {
    const tab = open(), { id } = tab;
    const done = putFromTab(key, tab);
    await settle();
    if (how === "closed") closeTab(id);
    else updateTab(id, { status: "ended" });
    await done;
    expect(asked).toEqual([]);
    expect(state.toasts[0]!.text).toMatch(why);
    expect(keyUnderway(id)).toBeUndefined();
  });

  it("leaves a host alone that has another address by then, or that nobody saved", async () => {
    for (const patch of [{}, { hostId: undefined }]) {
      set("services", "hosts", "payload", "hosts", 0, "hostname", "h1.example.net");
      const tab = open(patch);
      updateTab(tab.id, { status: "connected" });
      const done = putFromTab(key, tab);
      await settle();
      set("services", "hosts", "payload", "hosts", 0, "hostname", "moved.example.net");
      asked.at(-1)!.done();
      await done;
      expect(hosts()[0]!.auth).toEqual({ type: "password" });
      const { text, options } = state.toasts.at(-1)!;
      expect(text).toMatch(/^The key john@portal is on .+\. Save the host/);
      options.action.run();
      expect(state.overlays.at(-1)).toEqual({ kind: "host", draft: { hostname: "h1.example.net", port: 22, username: "john", auth: { type: "public_key", vault_key_id: "k" } } });
    }
  });

  it("says so when the key is there but the host could not be changed", async () => {
    const tab = open();
    updateTab(tab.id, { status: "connected" });
    const done = putFromTab(key, tab);
    await settle();
    state.refuse = new Error("host-1 was deleted on another device.");
    asked[0]!.done();
    await done;
    expect(state.toasts[0]).toMatchObject({ text: "The key john@portal is on host-1, but you still sign in as before. host-1 was deleted on another device.", options: { kind: "error" } });
  });

  it("puts its name behind the key, on one line and not cut in the middle of a letter", async () => {
    const tab = open();
    updateTab(tab.id, { status: "connected" });
    for (const [name, end] of [["a\nssh-ed25519 AAAA\t\x1b[2Jb", "a ssh-ed25519 AAAA  [2Jb"], ["  ", ""], ["😀".repeat(120), "😀".repeat(100)]] as const) {
      void putFromTab({ ...key, name }, tab);
      await settle();
      expect(asked.at(-1)!.line).toBe(`ssh-ed25519 REAL ${end}`.trim());
    }
  });
});
