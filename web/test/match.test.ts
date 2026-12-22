import { describe, expect, it } from "vitest";
import { pieces, rank, words } from "../src/lib/match";

const score = (query: string, text: string, fuzzy = true) => rank(words(query), [{ text, weight: 1 }], fuzzy)?.score;
const best = (query: string, texts: string[]) =>
  texts.filter((text) => score(query, text) !== undefined).sort((a, b) => score(query, b)! - score(query, a)!);

describe("rank", () => {
  it("prefers the whole text, then its start, then a word, then anything inside", () => {
    expect(best("web", ["cobweb", "my-web", "web-1", "web"])).toEqual(["web", "web-1", "my-web", "cobweb"]);
  });

  it("prefers the shorter title when the match is the same", () => {
    expect(best("web", ["web-1-with-a-long-name-that-goes-on", "web-1"])[0]).toBe("web-1");
  });

  it("finds letters in order only when asked, and only from the start of a word", () => {
    expect(score("pgp", "postgres-primary")).toBeGreaterThan(0);
    expect(score("rng", "Restart nginx")).toBeGreaterThan(0);
    expect(score("pgp", "postgres-primary", false)).toBeUndefined();
    expect(score("eb1", "web-1")).toBeUndefined();
    expect(score("zz", "web-1")).toBeUndefined();
  });

  it("needs every word, each in its own best field", () => {
    const fields = [{ text: "web-1", weight: 1 }, { text: "Production", weight: 0.5 }];
    expect(rank(words("prod web"), fields)?.ranges).toEqual([[[0, 3]], [[0, 4]]]);
    expect(rank(words("prod db"), fields)).toBeUndefined();
    expect(rank(words("web"), fields)!.score).toBeGreaterThan(rank(words("prod"), fields)!.score);
  });

  it("matches everything without words", () => expect(rank(words("  "), [{ text: "a", weight: 1 }])).toBeDefined());
});

describe("pieces", () => {
  it("cuts a text around the matches, also when they overlap", () => {
    expect(pieces("restart nginx", [[8, 10], [0, 2]])).toEqual([
      { text: "re", hit: true }, { text: "start ", hit: false }, { text: "ng", hit: true }, { text: "inx", hit: false },
    ]);
    expect(pieces("abcd", [[0, 3], [1, 2]]).map((piece) => piece.text)).toEqual(["abc", "d"]);
    expect(pieces("abc", [])).toEqual([{ text: "abc", hit: false }]);
  });
});
