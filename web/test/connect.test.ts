import { createStore } from "solid-js/store";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "./browser";
import { host } from "./fake-server";
import type { VaultAccess } from "../src/vault/vault";

const key = (id: string) => ({ id, name: id });
const state = vi.hoisted(() => ({ access: "unlocked" as VaultAccess, closed: [] as string[], overlays: [] as any[], toasts: [] as string[] }));
const [sync, set] = createStore<any>({ services: {} });
vi.mock("../src/data/sync", () => ({ get sync() { return sync; }, edit: vi.fn() }));
vi.mock("../src/vault/vault", () => ({ vaultAccess: () => state.access, vaultSettled: async () => {} }));
vi.mock("../src/vault/closed", () => ({ opensKey: async (key: { id: string }) => { if (state.closed.includes("broken")) throw new Error("no memory"); return !state.closed.includes(key.id); } }));
vi.mock("../src/shell/overlays", () => ({ openOverlay: (overlay: any) => { state.overlays.push(overlay); } }));
vi.mock("../src/ui/toast", () => ({ toast: (text: string) => { state.toasts.push(text); } }));
const profile = (hosts: any[], keys: any[], settings = {}) => set("services", { hosts: { payload: { hosts, groups: [] } }, vault: { payload: { keys } }, settings: { payload: settings }, snippets: { payload: { snippets: [] } } });
profile([], []);
const { connect, defaultKeyId, keyFor, parseTarget, quickConnect, setDefaultKey, splitAddress } = await import("../src/data/connect");
const { closeTab, tabs } = await import("../src/data/tabs");

beforeEach(() => { state.access = "unlocked"; state.closed = []; state.overlays = []; state.toasts = []; setDefaultKey(undefined); for (const tab of [...tabs]) closeTab(tab.id); });

describe("parseTarget", () => {
  it.each([
    ["john@example.com", "john", "example.com", 22],
    ["  ssh john@example.com -p 2222 ", "john", "example.com", 2222],
    ["ssh -p2222 john@example.com", "john", "example.com", 2222],
    ["john@example.com:2222", "john", "example.com", 2222],
    ["john@[::1]:22", "john", "::1", 22],
    ["john@[2001:db8::1]", "john", "2001:db8::1", 22],
    ["john@2001:db8::1", "john", "2001:db8::1", 22],
    ["john@[fe80::1%eth0]:23", "john", "fe80::1%eth0", 23],
    ["ssh://john@example.com:2222/", "john", "example.com", 2222],
    ["ssh://john@[::1]:2222", "john", "::1", 2222],
    ["svc.deploy_1$@10.0.0.1", "svc.deploy_1$", "10.0.0.1", 22],
  ])("%s", (text, username, hostname, port) => expect(parseTarget(text)).toEqual({ username, hostname, port }));

  it.each([
    "", "example.com", "@example.com", "john@", "ssh", "-oProxyCommand=x@example.com", "john@-oProxyCommand=x", "john@example.com -oProxyCommand=x",
    "john@example.com; rm -rf /", "john@example.com -p 0", "john@example.com -p 70000", "john@example.com -p 22 -p 23", "john@example.com -p 22a",
    "john@example.com:", "john@example.com:99999", "john:secret@example.com", "john@a@b", "john@[::1", "john@[example.com]", "http://john@example.com",
    "ssh://john@example.com/path", "john smith@example.com", "john@exa mple.com", "john@ex_ample.com",
  ])("refuses %j", (text) => expect(parseTarget(text)).toBeUndefined());
});

describe("pasted ssh commands", () => {
  it.each([
    ["$ ssh john@web", "john", "web", 22, undefined],
    ["ssh -l john web", "john", "web", 22, undefined],
    ["ssh -i ~/.ssh/id_ed25519 john@web -p 2222", "john", "web", 2222, "-i ~/.ssh/id_ed25519"],
    ["ssh -At -J bastion john@web", "john", "web", 22, "-At -J bastion"],
    ["ssh -vp2222 john@web", "john", "web", 2222, "-v"],
    ['ssh -o "ProxyCommand ssh -W %h:%p bastion" john@web', "john", "web", 22, '-o "ProxyCommand ssh -W %h:%p bastion"'],
    ["ssh -L8080:localhost:80 john@web sudo systemctl restart nginx", "john", "web", 22, "-L8080:localhost:80 sudo systemctl restart nginx"],
    ["ssh john@web 'df -h | sort'", "john", "web", 22, "'df -h | sort'"],
  ])("%s", (text, username, hostname, port, left) => expect(parseTarget(text)).toEqual({ username, hostname, port, left }));

  it.each(["ssh -Z john@web", "ssh --help", "ssh -p", "ssh john@web -l", "ssh -i key", "sshd john@web", "web uptime"])("refuses %j", (text) => expect(parseTarget(text)).toBeUndefined());
});

describe("splitAddress", () => {
  it("takes a pasted command apart and leaves a plain name alone", () => {
    expect(splitAddress("ssh john@web -p 2222")).toEqual({ username: "john", hostname: "web", port: 2222 });
    expect(splitAddress("john@web")).toEqual({ username: "john", hostname: "web" });
    expect(splitAddress("ssh -p 2222 -A web")).toEqual({ hostname: "web", port: 2222, left: "-A" });
    expect(splitAddress("web:2222")).toEqual({ hostname: "web", port: 2222 });
    expect(splitAddress("web.example.net")).toBeUndefined();
    expect(splitAddress("fe80::1")).toBeUndefined();
    expect(splitAddress("two words")).toBeUndefined();
  });
});

describe("keyFor", () => {
  const withKey = (id?: string) => host(1, { auth: { type: "public_key", key_path: null, ...(id ? { vault_key_id: id } : {}) } });
  it("uses the host's own key", () => {
    profile([], [key("a"), key("b")]);
    expect(keyFor(withKey("b"))).toEqual({ id: "b", required: true });
  });
  it("falls back to the default key, or the only key", () => {
    profile([], [key("a"), key("b")]);
    expect(keyFor(withKey("deleted"))).toEqual({ id: undefined, required: false });
    expect(keyFor(host(1, { auth: { type: "agent" } }))).toEqual({ id: undefined, required: false });
    setDefaultKey("b");
    expect(defaultKeyId()).toBe("b");
    expect(keyFor(withKey("deleted"))).toEqual({ id: "b", required: true });
    expect(keyFor(host(1, { auth: { type: "agent" } }))).toEqual({ id: "b", required: false });
    expect(keyFor(undefined)).toEqual({ id: "b", required: false });
    profile([], [key("c")]);
    expect(defaultKeyId()).toBe("c");
  });
  it("uses no key for password hosts", () => {
    profile([], [key("a")]);
    expect(keyFor(host(1, { auth: { type: "password" } }))).toEqual({ required: false });
    expect(keyFor(host(1, { auth: { type: "keyboard_interactive" } }))).toEqual({ required: false });
  });
});

describe("connecting", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve));
  const server = host(1, { auth: { type: "public_key", key_path: null, vault_key_id: "a" } });
  it("opens a tab with the key", async () => {
    profile([server], [key("a")]);
    connect(server, "uptime");
    await settle();
    expect(tabs[0]).toMatchObject({ name: "host-1", hostId: server.id, keyId: "a", run: "uptime", attach: false, status: "connecting" });
  });
  it.each(["loading", "locked"] as const)("leaves the question for the passkey to the terminal: %s", async (access) => {
    profile([server], [key("a")]);
    state.access = access;
    connect(server, "uptime");
    await settle();
    expect(tabs[0]).toMatchObject({ keyId: "a", run: "uptime" });
    expect(state.overlays).toHaveLength(0);
  });
  it("uses the default key only when the vault is open anyway", async () => {
    const agent = host(1, { auth: { type: "agent" } });
    profile([agent], [key("a")]);
    state.access = "locked";
    connect(agent);
    await settle();
    expect(tabs[0]!.keyId).toBeUndefined();
    closeTab(tabs[0]!.id);
    state.access = "unlocked";
    connect(agent);
    await settle();
    expect(tabs[0]!.keyId).toBe("a");
    // It would only get in the way of a host that does not name it.
    for (const closed of ["a", "broken"]) {
      state.closed = [closed];
      closeTab(tabs[0]!.id);
      connect(agent);
      await settle();
      expect(tabs[0]!.keyId).toBeUndefined();
    }
    // A host that names it says what is wrong.
    closeTab(tabs[0]!.id);
    connect(server);
    await settle();
    expect(tabs[0]!.keyId).toBe("a");
  });
  it("sees two entries of one key as one", async () => {
    profile([server], [{ ...key("a"), fingerprint: "SHA256:x" }, { ...key("b"), fingerprint: "SHA256:x" }]);
    expect(defaultKeyId()).toBe("a");
    expect(keyFor(host(1, { auth: { type: "public_key", key_path: null, vault_key_id: "b" } }))).toEqual({ id: "a", required: true });
  });
  it("asks for a username and refuses remote desktops", async () => {
    connect({ ...server, username: " " });
    expect(state.overlays[0]).toMatchObject({ kind: "host", focus: "username" });
    connect({ ...server, protocol: "vnc" });
    expect(state.toasts[0]).toMatch(/can't open remote desktops/);
    await settle();
    expect(tabs).toHaveLength(0);
  });
  it("uses the saved host for a typed address", async () => {
    profile([server], [key("a")]);
    quickConnect({ username: "john", hostname: "H1.example.net", port: 22 });
    await settle();
    expect(tabs[0]!.hostId).toBe(server.id);
    quickConnect({ username: "john", hostname: "other.example.net", port: 2222 });
    await settle();
    expect(tabs[1]).toMatchObject({ name: "john@other.example.net:2222", hostId: undefined });
  });
});
