import "./browser";
import { beforeEach, describe, expect, it } from "vitest";
import { changeSplit, joinTab, leaveGroup, splitOf } from "../src/data/splits";
import { closeTab, groupOf, mayJoin, moveTab, openTab, shownTabs, tabs } from "../src/data/tabs";
import { currentTab, go } from "../src/lib/router";
import { boxes, EVEN, half, lines, neighbour } from "../src/lib/split";

const id = (name: string) => `${name.repeat(8)}-1111-4111-8111-111111111111`.slice(0, 36);
const open = (name: string, beside?: Parameters<typeof joinTab>[1]) => openTab({ id: id(name), name, target: { hostname: name, port: 22, username: "john" }, attach: true }, beside && ((tab) => joinTab(tab, beside)));
/** "a (b c) d": who is open, and who is together. */
const strip = () => tabs.map((tab, at) => (tab.group && tabs[at - 1]?.group !== tab.group ? "(" : "") + tab.name + (tab.group && tabs[at + 1]?.group !== tab.group ? ")" : "")).join(" ");
const shown = () => shownTabs().map((tab) => tab[0]).join("");
const row = (name: string) => ({ tab: id(name), direction: "row" as const });

beforeEach(() => { for (const tab of [...tabs]) closeTab(tab.id); go({ page: "hosts" }); });

describe("terminals beside each other", () => {
  it("shows a group together and a single tab alone", () => {
    for (const name of "abc") open(name);
    joinTab(id("c"), row("a"));
    expect(strip()).toBe("(a c) b");
    expect(currentTab()).toBe(id("c"));
    expect(shown()).toBe("ac");
    go({ tab: id("b") });
    expect(shown()).toBe("b");
    go({ page: "hosts" });
    expect(shown()).toBe("");
  });

  it("opens a new one in its place, on the side that was asked for", () => {
    open("a"); open("b");
    open("c", row("a"));
    open("d", { tab: id("a"), direction: "column", before: true });
    expect(strip()).toBe("(d a c) b");
    // The first two decided how they lie.
    expect(splitOf(tabs[0]).direction).toBe("row");
  });

  it("takes four and no more, and nobody twice", () => {
    for (const name of "abcde") open(name);
    for (const name of "bcd") joinTab(id(name), row("a"));
    expect(mayJoin(tabs[0])).toBe(false);
    const before = strip();
    joinTab(id("e"), row("a"));
    joinTab(id("a"), row("a"));
    expect(strip()).toBe(before);
    expect(groupOf(tabs[0])).toHaveLength(4);
  });

  it("moves one to another place among the same terminals", () => {
    for (const name of "abc") open(name);
    joinTab(id("b"), row("a"));
    joinTab(id("c"), row("b"));
    joinTab(id("c"), { tab: id("a"), direction: "column", before: true });
    expect(strip()).toBe("(c a b)");
    expect(splitOf(tabs[0]).direction).toBe("row");
    closeTab(id("c"));
    joinTab(id("b"), { tab: id("a"), direction: "column", before: true });
    expect(strip()).toBe("(b a)");
    expect(splitOf(tabs[0]).direction).toBe("column");
  });

  it("keeps the others on screen when one closes, and is no group of one", () => {
    for (const name of "abcd") open(name);
    joinTab(id("b"), row("a"));
    joinTab(id("c"), row("b"));
    go({ tab: id("b") });
    closeTab(id("b"));
    expect(strip()).toBe("(a c) d");
    expect(currentTab()).toBe(id("c"));
    closeTab(id("c"));
    expect(strip()).toBe("a d");
    expect(currentTab()).toBe(id("a"));
    expect(shown()).toBe("a");
  });

  it("lets go of one, which stays open behind the others", () => {
    for (const name of "abcd") open(name);
    joinTab(id("b"), row("a"));
    joinTab(id("c"), row("b"));
    leaveGroup(id("a"));
    expect(strip()).toBe("(b c) a d");
    leaveGroup(id("b"));
    expect(strip()).toBe("c b a d");
  });

  it("follows a tab that is dragged along the strip", () => {
    for (const name of "abcde") open(name);
    joinTab(id("b"), row("a"));
    joinTab(id("c"), row("b"));
    moveTab(id("a"), 2);
    expect(strip()).toBe("(b c a) d e");
    // Between two that belong together there is no place for another.
    moveTab(id("e"), 1);
    expect(strip()).toBe("(b c a) e d");
    moveTab(id("d"), 0);
    expect(strip()).toBe("d (b c a) e");
    // Far away it is on its own.
    moveTab(id("c"), 0);
    expect(strip()).toBe("c d (b a) e");
    moveTab(id("b"), 4);
    expect(strip()).toBe("c d a e b");
  });

  it("goes from one group to another", () => {
    for (const name of "abcd") open(name);
    joinTab(id("b"), row("a"));
    joinTab(id("d"), { tab: id("c"), direction: "column" });
    joinTab(id("b"), row("d"));
    expect(strip()).toBe("a (c d b)");
    expect(splitOf(tabs[1]).direction).toBe("column");
  });

  it("remembers the lines, which leave everybody some room", () => {
    open("a"); open("b", row("a"));
    changeSplit(tabs[0]!, { x: 0.01 });
    expect(splitOf(tabs[1])).toEqual({ direction: "row", x: 0.15, y: 0.5 });
    expect(JSON.parse(sessionStorage.getItem("portal.splits")!)[tabs[0]!.group!].x).toBe(0.15);
    changeSplit(tabs[0]!, { direction: "column" });
    expect(splitOf(tabs[0])).toMatchObject({ direction: "column", x: 0.15 });
  });
});

describe("where terminals lie", () => {
  const area = (count: number, direction: "row" | "column") => boxes(count, { direction, x: 0.3, y: 0.6 }).reduce((sum, { width, height }) => sum + width * height, 0);
  it("fills the space", () => {
    for (const count of [1, 2, 3, 4]) for (const direction of ["row", "column"] as const) {
      expect(boxes(count, { direction, x: 0.3, y: 0.6 })).toHaveLength(count);
      expect(area(count, direction)).toBeCloseTo(1);
    }
  });
  it("has a line to drag between any two", () => {
    expect([1, 2, 3, 4].map((count) => lines(count, EVEN).map((line) => line.axis).join(""))).toEqual(["", "x", "xy", "xy"]);
    expect(lines(2, { ...EVEN, direction: "column" }).map((line) => line.axis)).toEqual(["y"]);
  });
  it("finds the neighbour on a side", () => {
    const four = boxes(4, EVEN), three = boxes(3, { ...EVEN, y: 0.7 });
    expect([neighbour(four, 0, "right"), neighbour(four, 0, "down"), neighbour(four, 3, "left"), neighbour(four, 3, "up")]).toEqual([1, 2, 2, 1]);
    expect([neighbour(four, 0, "left"), neighbour(four, 0, "up"), neighbour(four, 3, "right")]).toEqual([undefined, undefined, undefined]);
    // Two lie beside the big one: the taller one shares more with it.
    expect(neighbour(three, 0, "right")).toBe(1);
    expect(neighbour(three, 2, "left")).toBe(0);
  });
  it("knows which half a dragged tab would take", () => {
    expect([half(0.1, 0.5), half(0.9, 0.5), half(0.5, 0.05), half(0.45, 0.97)]).toEqual(["left", "right", "up", "down"]);
  });
});
