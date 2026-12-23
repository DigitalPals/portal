import { beforeEach, expect, it, vi } from "vitest";
import { json } from "./fake-server";
vi.mock("../src/ui/toast", () => ({ toast: vi.fn() }));
vi.mock("../src/shell/overlays", () => ({ openOverlay: vi.fn() }));
import type { Tab } from "../src/data/tabs";
import { visitPath } from "../src/files/visit";
import { openOverlay } from "../src/shell/overlays";
import { toast } from "../src/ui/toast";

const tab = { id: "s1", name: "web-1" } as Tab;
/** What is on the host: a size for a file, nothing for a folder. */
const disk: Record<string, number | null> = { "/srv/app": null, "/srv/app/a.log": 2_140_332, "web/x.ts": 12 };
let asked: string[];

beforeEach(() => {
  asked = [];
  vi.mocked(toast).mockClear();
  vi.mocked(openOverlay).mockClear();
  vi.stubGlobal("fetch", async (address: string, { body }: RequestInit) => {
    const url = new URL(address, "http://portal.test"), path = url.searchParams.get("path") ?? JSON.parse(body as string).path as string;
    asked.push(`${url.pathname.split("/").at(-1)} ${path}`);
    if (path === "x.ts") return json({ error: "Portal does not know in which folder the shell is.", code: "folder" }, 409);
    if (!(path in disk)) return json({ error: "There is no such file or folder on the host.", code: "missing" }, 404);
    if (url.pathname.endsWith("/download")) return json({ error: "You have no permission for this on the host.", code: "denied" }, 403);
    const size = disk[path];
    return json({ path, parent: "/", home: "/home/john", ...(size === null ? { entries: [], truncated: false } : { file: { name: path.split("/").at(-1), kind: "file", size } }) });
  });
});

it("opens a folder, and only offers to download a file", async () => {
  await visitPath(tab, "/srv/app", true);
  expect(openOverlay).toHaveBeenCalledWith({ kind: "files", tab, path: "/srv/app" });
  await visitPath(tab, "/srv/app/a.log", true);
  const [text, options] = vi.mocked(toast).mock.lastCall!;
  expect([text, options!.action!.label]).toEqual(["a.log, 2.1 MB", "Download"]);
  expect(asked).toEqual(["files /srv/app", "files /srv/app/a.log"]);
  options!.action!.run();
  await new Promise((resolve) => setTimeout(resolve));
  expect(asked.at(-1)).toBe("download /srv/app/a.log");
  expect(toast).toHaveBeenLastCalledWith("You have no permission for this on the host.", { kind: "error" });
});

it("finds a file of a diff behind its a/ or b/", async () => {
  await visitPath(tab, "b/web/x.ts", true);
  expect(asked).toEqual(["files b/web/x.ts", "files web/x.ts"]);
  expect(vi.mocked(toast).mock.lastCall![0]).toBe("x.ts, 12 B");
});

it("says what is wrong after a click with the key, and nothing after a tap that may have meant something else", async () => {
  await visitPath(tab, "/no/such", true);
  await visitPath(tab, "x.ts", true);
  expect(vi.mocked(toast).mock.calls.map(([text]) => text)).toEqual(["There is no /no/such on this host.", "Portal can't find x.ts, because this shell does not tell in which folder it is."]);
  vi.mocked(toast).mockClear();
  await visitPath(tab, "/no/such", false);
  expect(toast).not.toHaveBeenCalled();
  // A folder does not cover the terminal before somebody asked for it.
  await visitPath(tab, "/srv/app", false);
  expect(openOverlay).not.toHaveBeenCalled();
  expect(vi.mocked(toast).mock.lastCall![1]!.action!.label).toBe("Open");
});
