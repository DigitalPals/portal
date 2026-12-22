import { describe, expect, it } from "vitest";
import { dropIndex } from "../src/shell/dragTab";

describe("dropIndex", () => {
  const boxes = [0, 104, 208, 312].map((left) => ({ left, width: 100 }));
  it("passes a neighbour once its middle is covered, in both directions", () => {
    expect([0, 53, 55, 157, 159, 400].map((moved) => dropIndex(boxes, 0, moved))).toEqual([0, 0, 1, 1, 2, 3]);
    expect([0, -53, -55, -157, -159, -400].map((moved) => dropIndex(boxes, 3, moved))).toEqual([3, 3, 2, 2, 1, 0]);
    expect(dropIndex(boxes, 1, -60)).toBe(0);
  });
});
