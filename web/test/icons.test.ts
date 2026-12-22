import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { expect, it } from "vitest";
import { more } from "../src/ui/icons";

// Icons in ui/icons.ts load after the first page. One that the first page needs would
// stay empty there, and nothing else says so.
const src = join(import.meta.dirname, "../src");
const text = (file: string) => readFileSync(file, "utf8");

/** The files that load together with this one. */
function together(file: string, found = new Set<string>()): Set<string> {
  if (found.has(file)) return found;
  found.add(file);
  for (const [, path] of text(file).matchAll(/^(?:import|export) (?!type\b)(?:[^";]*? from )?"(\.[^"]*)";/gm)) {
    const next = ["", ".ts", ".tsx", "/index.ts"].map((end) => join(dirname(file), path + end)).find((name) => /\.tsx?$/.test(name) && existsSync(name));
    if (next) together(next, found);
  }
  return found;
}
const icons = (file: string) => [...text(file).matchAll(/\b(?:icon|name)(?:=|: )(?:\{[^{}]*\}|"[^"]*"|[^,;{}]*\?[^,;{}]*)/g)].flatMap(([part]) => [...part.matchAll(/"([^"]+)"/g)].map(([, name]) => name!)).filter((name) => name in more);
const needs = (files: Iterable<string>) => [...files].flatMap((file) => icons(file).map((name) => `${relative(src, file)}: ${name}`));

const first = together(join(src, "main.tsx"));

it("has every icon of the first page in the first load", () => {
  expect(first.size).toBeGreaterThan(30);
  expect([...first].map((file) => relative(src, file))).not.toContain("ui/icons.ts");
  expect(needs(first)).toEqual([]);
});

it("loads the other icons with the parts that use them", () => {
  const parts = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file)).map((file) => join(src, file))
    .flatMap((file) => [...text(file).matchAll(/import\("(\.[^"]*)"\)/g)].map(([, path]) => [".ts", ".tsx"].map((end) => join(dirname(file), path + end)).find(existsSync)!));
  expect(parts.length).toBeGreaterThan(10);
  for (const part of new Set(parts)) {
    // Shell.tsx fetches them (with the menu) next to the terminal, and a menu loads them itself.
    if (/\/terminal\/|more\.ts$/.test(part)) continue;
    const files = together(part);
    if (!files.has(join(src, "ui/icons.ts"))) expect(needs(files), relative(src, part)).toEqual([]);
  }
});
