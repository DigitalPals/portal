import "./browser";
import { describe, expect, it } from "vitest";
import { number } from "../src/data/names";

const named = (...all: [id: string, name: string][]) => all.map(([id, name]) => ({ id, name }));
const list = (names: Map<string, string>) => [...names].map(([id, name]) => `${id}=${name}`).sort();

describe("names of sessions on the same host", () => {
  it("numbers the second and later ones", () => {
    expect(list(number(named(["a", "web"], ["b", "web"], ["c", "db"], ["d", "web"]), new Map()))).toEqual(["a=web", "b=web 2", "c=db", "d=web 3"]);
  });
  it("keeps a number when an older session ends, and gives a free one to the next", () => {
    const before = number(named(["a", "web"], ["b", "web"], ["c", "web"]), new Map());
    const after = number(named(["b", "web"], ["c", "web"]), before);
    expect(list(after)).toEqual(["b=web 2", "c=web 3"]);
    expect(list(number(named(["b", "web"], ["c", "web"], ["d", "web"]), after))).toEqual(["b=web 2", "c=web 3", "d=web"]);
  });
  it("follows a new name, also one that only starts the same", () => {
    const before = number(named(["a", "web"], ["b", "web"]), new Map());
    expect(list(number(named(["a", "web"], ["b", "web logs"]), before))).toEqual(["a=web", "b=web logs"]);
    expect(list(number(named(["a", "website"], ["b", "web"]), before))).toEqual(["a=website", "b=web 2"]);
  });
  it("does not give out a name somebody chose", () => {
    expect(list(number(named(["a", "web 2"], ["b", "web"], ["c", "web"]), new Map()))).toEqual(["a=web 2", "b=web", "c=web 3"]);
  });
});
