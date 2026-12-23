import { Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
import "./browser";
import type { FileItem } from "../src/api/types";
import { canType, crumbs, fileAddress, fileSize, filtered, hostName, isFile, join, numbered, quote, sorted, visible } from "../src/files/paths";
import { folderInTitle, followShell, shellFolder } from "../src/files/shell";
import { installLinks } from "../src/terminal/links";
import { findPaths, installPaths } from "../src/terminal/paths";

describe("paths in the output of a program", () => {
  const paths = (text: string) => findPaths(text).map(({ path }) => path);
  it("are found between words, brackets and quotes", () => {
    expect(paths("cat /var/log/syslog, ~/notes.md or ./dist/app.js. See src/main.rs...")).toEqual(["/var/log/syslog", "~/notes.md", "./dist/app.js", "src/main.rs"]);
    expect(paths("at run (/srv/app/index.js:10:15) [docs](docs/api.md) <../x>")).toEqual(["/srv/app/index.js", "docs/api.md", "../x"]);
    expect(paths(`'/srv/My Files/a.txt' "./a b.txt" /srv/My\\ Files/it\\'s`)).toEqual(["/srv/My Files/a.txt", "./a b.txt", "/srv/My Files/it's"]);
    expect(paths("PATH=/usr/bin:/usr/local/bin --config=/etc/x.conf 10.0.0.5:/srv/nfs")).toEqual(["/usr/bin", "/usr/local/bin", "/etc/x.conf", "/srv/nfs"]);
    expect(paths("john@demo:~/src$ ls docs/ .github/workflows/test.yml @types/node/index.d.ts größe/ü.txt")).toEqual(["~/src", "docs/", ".github/workflows/test.yml", "@types/node/index.d.ts", "größe/ü.txt"]);
    expect(paths("│ app/[id]/(shop)/page.tsx │ /etc │")).toEqual(["app/[id]/(shop)/page.tsx", "/etc"]);
  });
  it("take their line number along, but do not ask for it", () => {
    const text = "error: src/main.rs:42:7: no. src/app.ts(12,5): no. /etc/hosts:3:127.0.0.1 b/web/x.ts#L4";
    expect(findPaths(text).map(({ start, end, path }) => [text.slice(start, end), path])).toEqual([
      ["src/main.rs:42:7", "src/main.rs"], ["src/app.ts(12,5)", "src/app.ts"], ["/etc/hosts:3:127", "/etc/hosts"], ["b/web/x.ts", "b/web/x.ts"],
    ]);
  });
  it("are not seen in everything with a slash", () => {
    for (const text of [
      "and/or TCP/IP N/A I/O w/ 24/7 1/2 2026/12/22 km/h. 50%/s", "HTTP/1.1 Mozilla/5.0 text/html application/json origin/main",
      "https://example.com/path/file.html mailto:a@b.nl/x.txt github.com/john/portal github.com/x/y.git", "// a comment //x/y.ts s3://bucket/key.txt",
      "/help /model / .. ~ ./ ~/ ../..", "…/src/x.ts ...left/out.ts", "if [ -x a.txt ]; then notes.md; fi",
    ]) expect(paths(text), text).toEqual([]);
  });
  it("come from links that a program makes itself, too", () => {
    expect(["file://web-1/srv/My%20Files/%C3%BC.txt", "file:/home/john"].map(fileAddress)).toEqual(["/srv/My Files/ü.txt", "/home/john"]);
    expect(["https://a.nl/x", "file:///%E0%A4%A", "nonsense", "javascript:alert(1)"].map(fileAddress)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("are asked for after a click only, and leave web addresses alone", async () => {
    const term = new Terminal({ cols: 20, rows: 5, allowProposedApi: true });
    const providers: Parameters<Terminal["registerLinkProvider"]>[0][] = [];
    term.registerLinkProvider = (provider) => { providers.push(provider); return { dispose() {} }; };
    const web = { hover: vi.fn(), tap: vi.fn() }, files = { hover: vi.fn(), visit: vi.fn() };
    installLinks(term, "web-1", web);
    installPaths(term, files);
    await new Promise<void>((done) => term.write("日本 see /srv/app/src/index.js:10 https://a.nl/x/y.js", done));
    const links = await new Promise<any[]>((answer) => providers[1]!.provideLinks(2, (found) => answer(found ?? [])));
    expect(links.map((link) => [link.text, link.range])).toEqual([["/srv/app/src/index.js", { start: { x: 10, y: 1 }, end: { x: 13, y: 2 } }]]);
    links[0].hover({}, "");
    expect(files.hover).toHaveBeenLastCalledWith("/srv/app/src/index.js");
    expect(files.visit).not.toHaveBeenCalled();
    links[0].activate({ button: 2, ctrlKey: true }, links[0].text);
    expect(files.visit).not.toHaveBeenCalled();
    links[0].activate({ button: 0, ctrlKey: true }, links[0].text);
    links[0].activate({ button: 0, ctrlKey: false }, links[0].text);
    expect(files.visit.mock.calls).toEqual([["/srv/app/src/index.js", true], ["/srv/app/src/index.js", false]]);
    const { linkHandler } = term.options;
    linkHandler!.activate({ button: 0, ctrlKey: true } as MouseEvent, "file://web-1/etc/hosts", links[0].range);
    expect(files.visit).toHaveBeenLastCalledWith("/etc/hosts", true);
    linkHandler!.activate({ button: 0, ctrlKey: false } as MouseEvent, "https://a.nl/", links[0].range);
    expect(web.tap).toHaveBeenCalledWith("https://a.nl/");
    expect(files.visit).toHaveBeenCalledTimes(3);
  });
});

describe("the folder of the shell", () => {
  it("is in the title that common shells set", () => {
    expect(["john@web-1: ~/src", "john@web-1:/var/www/my site", "john@web-1: ~"].map(folderInTitle)).toEqual(["~/src", "/var/www/my site", "~"]);
    expect(["vim ~/x", "✳ Claude Code", "john@web-1", "me: /x", "a@b: c", "https://a@b: /x"].map(folderInTitle)).toEqual(Array(6).fill(undefined));
  });
  it("is what the shell said last, whatever title a program has", async () => {
    const term = new Terminal({ allowProposedApi: true });
    const after = async (output: string) => { await new Promise<void>((done) => term.write(output, done)); return shellFolder("s1"); };
    followShell("s1", term);
    expect(await after("$ ")).toBeUndefined();
    expect(await after("\x1b]0;john@web-1: ~/src\x07")).toBe("~/src");
    expect(await after("\x1b]2;htop\x07")).toBe("~/src");
    expect(await after("\x1b]7;file://web-1/srv/my%20app\x1b\\")).toBe("/srv/my app");
    expect(await after("\x1b]7;nonsense\x07")).toBe("/srv/my app");
    expect(shellFolder("s2")).toBeUndefined();
  });
});

describe("names and paths", () => {
  it("join and come apart", () => {
    expect([join("/", "etc"), join("/etc", "x")]).toEqual(["/etc", "/etc/x"]);
    expect(crumbs("/")).toEqual([{ name: "/", path: "/" }]);
    expect(crumbs("/srv/my app").map(({ path }) => path)).toEqual(["/", "/srv", "/srv/my app"]);
  });
  it("are quoted so that every shell reads the same", () => {
    expect(quote("/srv/app-1.2/größe_ü.txt")).toBe("/srv/app-1.2/größe_ü.txt");
    expect(quote("/a b/it's $HOME;`x`\\")).toBe("/a\\ b/it\\'s\\ \\$HOME\\;\\`x\\`\\\\");
    expect([canType("/a b"), canType("/a\nrm -rf"), canType("/\x9b")]).toEqual([true, false, false]);
  });
  it("hide nothing", () => {
    expect(visible("a\nb\u202egpj.exe")).toBe("a\ufffdb\ufffdgpj.exe");
    expect(visible("👩‍💻 größe 日本.txt")).toBe("👩‍💻 größe 日本.txt");
    expect(hostName("gro\u0308ße a/b.txt")).toBe("größe a_b.txt");
  });
  it("get a number in front of the ending", () => {
    expect(["notes.md", "a.tar.gz", "v1.2.txt", "Makefile", ".bashrc", "a\nb.txt"].map((name) => numbered(name, 2))).toEqual(["notes-2.md", "a-2.tar.gz", "v1.2-2.txt", "Makefile-2", ".bashrc-2", "a\nb-2.txt"]);
  });
  it("have a size that people can read", () => {
    expect([0, 712, 999, 1000, 2140, 9949, 9950, 48_000_000, 999_600_000, 3e15, 7e18].map(fileSize)).toEqual(["0 B", "712 B", "999 B", "1 KB", "2.1 KB", "9.9 KB", "10 KB", "48 MB", "1 GB", "3 PB", "7,000 PB"]);
  });
});

describe("a list of files", () => {
  const item = (name: string, kind: FileItem["kind"] = "file", more: Partial<FileItem> = {}): FileItem => ({ name, kind, ...more });
  const names = (items: FileItem[]) => items.map(({ name }) => name);
  it("starts with the folders and counts like people do", () => {
    const all = [item("b10"), item("b9"), item("Zoo", "folder"), item("to-app", "link", { folder: true }), item("apple"), item("to-file", "link", { size: 1 })];
    expect(names(sorted(all))).toEqual(["to-app", "Zoo", "apple", "b9", "b10", "to-file"]);
    expect(all.map(isFile)).toEqual([true, true, false, false, true, true]);
    expect([item("socket", "other"), item("broken", "link")].map(isFile)).toEqual([false, false]);
  });
  it("shows hidden files when asked, also by a filter that starts with a dot", () => {
    const all = [item(".bashrc"), item("bash notes.md"), item("Notes Bash.txt")];
    expect(names(filtered(all, "", false))).toEqual(["bash notes.md", "Notes Bash.txt"]);
    expect(names(filtered(all, "", true))).toHaveLength(3);
    expect(names(filtered(all, "bash NOTES", false))).toEqual(["bash notes.md", "Notes Bash.txt"]);
    expect(names(filtered(all, ".bash", false))).toEqual([".bashrc"]);
    expect(filtered(all, "nothing", true)).toEqual([]);
  });
});
