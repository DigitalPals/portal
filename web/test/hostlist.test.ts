import { describe, expect, it } from "vitest";
import type { Host, HostGroup } from "../src/api/types";
import { bestHost, filterHosts, indexHosts, sections, step, type Section } from "../src/lib/hostlist";

const host = (name: string, extra: Partial<Host> = {}): Host => ({
  id: name, name, hostname: `${name}.example.net`, port: 22, username: "john", protocol: "ssh", auth: { type: "agent" },
  agent_forwarding: false, port_forwards: [], tags: [], created_at: "", updated_at: "", ...extra,
});
const group = (id: string, parent_id?: string): HostGroup => ({ id, name: id, collapsed: false, created_at: "", ...(parent_id ? { parent_id } : {}) });
const used = (item: Host) => item.last_connected;
const outline = (list: Section[]) => list.map((item) => [[...item.parents.map((parent) => parent.id), item.id].join("/"), item.hosts.map((one) => one.id).join(), item.total]);

describe("sections", () => {
  it("puts child groups after their parent, counts them there, and ends with hosts without a group", () => {
    const list = sections([host("b", { group_id: "eu" }), host("a", { group_id: "eu" }), host("x"), host("p", { group_id: "prod" })],
      [group("prod"), group("home"), group("eu", "prod")], "name", used);
    expect(outline(list)).toEqual([["prod", "p", 3], ["prod/eu", "a,b", 2], ["home", "", 0], ["", "x", 1]]);
  });

  it("survives missing parents, cycles and unknown groups", () => {
    const list = sections([host("a", { group_id: "gone" }), host("b", { group_id: "one" })],
      [group("lost", "gone"), group("one", "two"), group("two", "one"), group("self", "self")], "name", used);
    expect(list.map((item) => item.id).sort()).toEqual(["", "lost", "one", "self", "two"]);
    expect(list.flatMap((item) => item.hosts).length).toBe(2);
  });

  it("sorts by name with numbers in order, or by last use", () => {
    const hosts = [host("web-10"), host("web-2", { last_connected: "2026-01-01T00:00:00Z" }), host("Web-1"), host("db", { last_connected: "2026-02-01T00:00:00Z" })];
    expect(sections(hosts, [], "name", used)[0]!.hosts.map((item) => item.id)).toEqual(["db", "Web-1", "web-2", "web-10"]);
    expect(sections(hosts, [], "recent", used)[0]!.hosts.map((item) => item.id)).toEqual(["db", "web-2", "Web-1", "web-10"]);
  });
});

describe("filterHosts", () => {
  const all = sections([
    host("web-1", { group_id: "Production", tags: ["nginx"] }), host("web-2", { last_connected: "2026-01-01T00:00:00Z" }),
    host("nas", { username: "admin", port: 2222, detected_os: "freebsd" }), host("cobweb"),
  ], [group("Production")], "name", used);
  const index = indexHosts(all, (item) => item.detected_os && "FreeBSD");
  const find = (query: string) => [...(filterHosts(query, index) ?? []).keys()].sort();

  it("looks at name, address, user, port, tag, group and system", () => {
    expect(find("nginx")).toEqual(["web-1"]);
    expect(find("prod")).toEqual(["web-1"]);
    expect(find("freebsd")).toEqual(["nas"]);
    expect(find("admin")).toEqual(["nas"]);
    expect(find("admin@nas")).toEqual(["nas"]);
    expect(find("2222")).toEqual(["nas"]);
    expect(find("web prod")).toEqual(["web-1"]);
    expect(find("nothing")).toEqual([]);
    expect(filterHosts("  ", index)).toBeUndefined();
  });

  it("connects to the best match, and to the last used one on a tie", () => {
    const best = (query: string) => bestHost(filterHosts(query, index)!, all, used)?.id;
    expect(best("web")).toBe("web-2");
    expect(best("web-1")).toBe("web-1");
    expect(best("nothing")).toBeUndefined();
  });
});

describe("step", () => {
  // Three columns:  a b c / d e  |  f  |  g h i / j
  const lists = [["a", "b", "c", "d", "e"], [], ["f"], ["g", "h", "i", "j"]];
  const walk = (from: string, key: Parameters<typeof step>[2]) => step(lists, from, key, 3);
  it("moves within and across sections", () => {
    expect([walk("a", "ArrowDown"), walk("c", "ArrowDown"), walk("e", "ArrowDown"), walk("f", "ArrowDown"), walk("j", "ArrowDown")]).toEqual(["d", "e", "f", "g", undefined]);
    expect([walk("a", "ArrowUp"), walk("d", "ArrowUp"), walk("f", "ArrowUp"), walk("h", "ArrowUp")]).toEqual(["above", "a", "d", "f"]);
    expect([walk("e", "ArrowRight"), walk("f", "ArrowLeft"), walk("a", "ArrowLeft"), walk("d", "Home"), walk("d", "End")]).toEqual(["f", "e", undefined, "a", "j"]);
    expect(walk("gone", "ArrowDown")).toBe("a");
  });
});
