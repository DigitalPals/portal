import { expect, it } from "vitest";
import { nextCard } from "../src/lib/arrows";

it("moves between the cards of a grid", () => {
  // 0 1 2
  // 3 4 5
  // 6 7
  const go = (at: number, key: Parameters<typeof nextCard>[3]) => nextCard(at, 8, 3, key);
  expect([go(0, "ArrowRight"), go(7, "ArrowRight"), go(0, "ArrowLeft"), go(3, "ArrowLeft")]).toEqual([1, 7, 0, 2]);
  expect([go(1, "ArrowDown"), go(5, "ArrowDown"), go(7, "ArrowDown")]).toEqual([4, 7, 7]);
  expect([go(4, "ArrowUp"), go(2, "ArrowUp")]).toEqual([1, -1]);
  expect([go(4, "Home"), go(4, "End")]).toEqual([0, 7]);
});
