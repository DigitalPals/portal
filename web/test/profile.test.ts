import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeServer, FakeStream, host, json } from "./fake-server";
import {
  deleteGroup, deleteHost, duplicateHost, findHost, hostOs, lastConnected, machineName, newGroup, newHost, restoreHost, saveGroup, saveHost, startFacts, unknownOs, validateHost,
} from "../src/data/hosts";
import { announce } from "../src/data/live";
import { deleteSnippet, newSnippet, restoreSnippet, saveSnippet } from "../src/data/snippets";
import { startSync, sync } from "../src/data/sync";

let server: FakeServer;
let stop: () => void;
const saved = () => server.services.hosts.payload as { hosts: any[]; groups: any[] };
beforeEach(async () => {
  FakeStream.all = [];
  server = new FakeServer([host(1), host(2, { color: "blue" } as never), host(3)]);
  stop = startSync();
  await vi.waitFor(() => expect(sync.ready).toBe(true));
});
afterEach(() => stop());
const id = (n: number) => host(n).id;

describe("hosts", () => {
  it("writes a new host without what is empty", async () => {
    await saveHost({ ...newHost(), updated_at: "2027-01-01T00:00:00Z", name: " web ", hostname: " example.net ", notes: "  ", tags: [" a ", ""], group_id: "", auth: { type: "public_key", vault_key_id: "k" } });
    const { id: _id, created_at, updated_at, ...rest } = saved().hosts[3];
    expect(rest).toEqual({
      name: "web", hostname: "example.net", port: 22, username: "", auth: { type: "public_key", vault_key_id: "k" }, tags: ["a"],
    });
    expect(updated_at).toBe(created_at);
  });

  it("changes only what the user changed", async () => {
    const base = structuredClone(host(2));
    const draft = { ...base, name: "renamed", notes: "hello" };
    server.announce = false;
    server.change("hosts", (payload) => { payload.hosts[1].username = "root"; payload.hosts[1].tags = []; });
    await saveHost(draft, base);
    const { updated_at, ...rest } = saved().hosts[1];
    const { updated_at: before, ...same } = host(2);
    expect(rest).toEqual({ ...same, color: "blue", name: "renamed", notes: "hello", username: "root", tags: [] });
    expect(Date.parse(updated_at)).toBeGreaterThan(Date.parse(before));
    await saveHost({ ...findHost(id(2))!, notes: "" });
    expect("notes" in saved().hosts[1]).toBe(false);
  });

  it("sends nothing when nothing changed", async () => {
    server.requests = [];
    await saveHost(findHost(id(1))!);
    expect(server.requests).toHaveLength(0);
  });

  it("says when the host is gone", async () => {
    const draft = { ...host(1), name: "late" };
    server.announce = false;
    server.change("hosts", (payload) => { payload.hosts.shift(); });
    await expect(saveHost(draft)).rejects.toThrow("host-1 was deleted on another device.");
    expect(saved().hosts).toHaveLength(2);
  });

  it("deletes and restores in place", async () => {
    const gone = findHost(id(2))!;
    const copy = JSON.parse(JSON.stringify(gone));
    await deleteHost(id(2));
    expect(saved().hosts.map((item) => item.id)).toEqual([id(1), id(3)]);
    await restoreHost(copy);
    expect(saved().hosts.map((item) => item.id)).toEqual([id(1), id(2), id(3)]);
    expect(saved().hosts[1]).toEqual(copy);
    await restoreHost(copy);
    expect(saved().hosts).toHaveLength(3);
  });

  it("duplicates with unknown fields and new ids", async () => {
    const copy = await duplicateHost(id(2));
    expect(copy.name).toBe("host-2 copy");
    expect(copy.id).not.toBe(id(2));
    expect(saved().hosts[3]).toMatchObject({ color: "blue", hostname: "h2.example.net" });
    expect((await duplicateHost(id(2))).name).toBe("host-2 copy 2");
  });

  it("moves hosts and child groups out of a deleted group", async () => {
    const [a, b, c] = [newGroup("a"), newGroup("b"), newGroup("c")];
    await Promise.all([saveGroup(a), saveGroup({ ...b, parent_id: a.id }), saveGroup({ ...c, parent_id: b.id })]);
    await saveHost({ ...findHost(id(1))!, group_id: b.id });
    await deleteGroup(b.id);
    expect(saved().groups.map((group) => [group.name, group.parent_id])).toEqual([["a", undefined], ["c", a.id]]);
    expect("group_id" in saved().hosts[0]).toBe(false);
    await deleteGroup(a.id);
    expect("parent_id" in saved().groups[0]).toBe(false);
  });

  it("gets the system and the last connection of an address from the server", async () => {
    let facts: object[] = [{ target_user: "john", target_host: "h1.example.net", target_port: 22, uname: "Linux", node: "srv-17", os_release: "ID=debian", connected_at: "2026-12-21T10:00:00Z" }];
    server.other = (_, path) => (path === "/api/hosts/facts" ? json({ facts }) : undefined);
    const stopFacts = startFacts();
    expect(unknownOs(findHost(id(1))!)).toBe(true);
    announce("facts");
    await vi.waitFor(() => expect(hostOs(findHost(id(1)))).toBe("debian"));
    expect(lastConnected(findHost(id(1))!)).toBe("2026-12-21T10:00:00Z");
    expect([machineName(findHost(id(1))!), machineName(host(2))]).toEqual(["srv-17", undefined]);
    // The same address in another spelling; another port is another machine.
    expect(hostOs(host(1, { hostname: "H1.Example.NET" }))).toBe("debian");
    expect(hostOs(host(1, { id: "other", port: 2222 }))).toBeUndefined();
    expect(lastConnected(host(2))).toBeUndefined();
    facts = [];
    announce("facts");
    await vi.waitFor(() => expect(hostOs(findHost(id(1)))).toBeUndefined());
    stopFacts();
  });
});

it("saves, deletes and restores snippets", async () => {
  const snippets = () => server.services.snippets.payload.snippets;
  const first = newSnippet({ name: "disk", command: " df -h ", description: " " });
  await saveSnippet(first);
  await saveSnippet(newSnippet({ name: "second", command: "ls" }));
  expect(Object.keys(snippets()[0]).sort()).toEqual(["command", "created_at", "host_ids", "id", "name", "tags", "updated_at"]);
  expect(snippets()[0].command).toBe("df -h");
  server.requests = [];
  await saveSnippet({ ...snippets()[0] });
  expect(server.requests).toHaveLength(0);
  const copy = structuredClone(snippets()[0]);
  await deleteSnippet(first.id);
  expect(snippets().map((item: any) => item.name)).toEqual(["second"]);
  await restoreSnippet(copy);
  expect(snippets().map((item: any) => item.name)).toEqual(["disk", "second"]);
});

describe("validation", () => {
  const check = (patch: object) => validateHost({ name: "x", hostname: "example.com", port: 22, username: "john", ...patch });
  it.each(["192.168.1.1", "::1", "2001:db8::1", "::ffff:192.168.1.1", "[2001:db8::1]", "fe80::1%eth0", "example.com", "my-host", "a", "a1", "example.com.", " a.b "])(
    "accepts the address %s", (hostname) => expect(check({ hostname })).toEqual({}));
  it.each(["", "   ", "[127.0.0.1]", "127.0.0.1%eth0", "fe80::1%", "-invalid", "invalid-", "invalid..host", ".invalid", ".", "invalid_host", "invalid host", "invalid@host", "a:22", "1:2:3", "x".repeat(64), "é.com", `${"a.".repeat(127)}aa`])(
    "refuses the address %j", (hostname) => expect(check({ hostname }).hostname).toBeTruthy());
  it.each([[22, true], ["1", true], [" 65535 ", true], [0, false], ["65536", false], ["abc", false], ["22a", false], ["-1", false], ["", false], [NaN, false], [22.5, false]])(
    "port %j", (port, ok) => expect(!check({ port }).port).toBe(ok));
  it.each([["root", true], ["_system", true], ["user.name", true], ["svc-account$", true], ["", true], ["123user", false], ["-user", false], ["user@host", false], ["user name", false], ["svc$account", false], ["a".repeat(257), false]])(
    "username %j", (username, ok) => expect(!check({ username }).username).toBe(ok));
  it("needs a name", () => expect(check({ name: " " })).toEqual({ name: "Enter a name." }));
});
