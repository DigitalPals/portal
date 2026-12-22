import { Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
import { extent } from "../src/terminal/bytes";
import { cleanPaste, clipboardText, fromEvent, pasteName } from "../src/terminal/clipboard";
import { withModifiers } from "../src/terminal/keys";
import { allowed, findAddresses, plainAddress } from "../src/terminal/links";
import { isQuestion, runWhenReady, signInRefused } from "../src/terminal/runner";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("links", () => {
  const urls = (text: string) => findAddresses(text).map(({ url }) => url);
  it("leaves out the punctuation around an address", () => {
    expect(urls("See https://example.com/a?b=1, (http://x.nl/p) or <mailto:me@x.nl>.")).toEqual(["https://example.com/a?b=1", "http://x.nl/p", "mailto:me@x.nl"]);
    expect(urls("https://en.wikipedia.org/wiki/Bash_(Unix_shell)")).toEqual(["https://en.wikipedia.org/wiki/Bash_(Unix_shell)"]);
    expect(urls('"https://a.nl/x" src/main.rs:42 ftp://a.nl')).toEqual(["https://a.nl/x"]);
  });
  it("opens web and mail addresses only", () => {
    expect(["https://a.nl", "http://a.nl", "mailto:a@b.nl"].every(allowed)).toBe(true);
    expect(["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "ssh://a", "nonsense"].some(allowed)).toBe(false);
  });
  it("shows what an address hides", () => {
    expect(plainAddress("https://a.nl/x?b=1#c")).toBe("https://a.nl/x?b=1#c");
    expect(plainAddress("https://\u0430pple.com/")).toBe("https://xn--pple-43d.com/"); // a Cyrillic letter
    expect(plainAddress("https://evil.example/\u202Emoc.elgoog//:sptth")).toBe("https://evil.example/%E2%80%AEmoc.elgoog//:sptth");
    expect(plainAddress("mailto:a\u202Eb@x.nl")).toBe("mailto:a%E2%80%AEb@x.nl");
  });
});

describe("keys with Ctrl and Alt from the bar", () => {
  const press = (key: string, ctrl: boolean, alt: boolean) => withModifiers(key, { ctrl, alt });
  it("makes control characters", () => {
    expect(press("c", true, false)).toBe("\x03");
    expect(press("[", true, false)).toBe("\x1b");
    expect(press(" ", true, false)).toBe("\0");
    expect(press("b", false, true)).toBe("\x1bb");
    expect(press("x", true, true)).toBe("\x1b\x18");
  });
  it("adds them to the arrows and leaves longer text alone", () => {
    expect(press("\x1b[C", true, false)).toBe("\x1b[1;5C");
    expect(press("\x1bOA", false, true)).toBe("\x1b[1;3A");
    expect(press("hello", true, false)).toBe("hello");
  });
});

describe("clipboard", () => {
  it("cannot end a paste early", () => {
    expect(cleanPaste("ls\x1b[201~\rrm -rf /\n\tx\u009b")).toBe("ls[201~\rrm -rf /\n\tx");
  });
  it("reads what a program copies, and never answers a question", () => {
    expect(clipboardText("c;aMOpbGxv")).toBe("héllo");
    expect(clipboardText("c;?")).toBeUndefined();
    expect(clipboardText("c;")).toBeUndefined();
    expect(clipboardText("c;%%%")).toBeUndefined();
  });
  it("prefers text to a picture of it", () => {
    const image = new File(["x"], "a.png", { type: "image/png" });
    const data = (text: string, files: File[]) => ({ getData: () => text, files }) as unknown as DataTransfer;
    expect(fromEvent(data("cells", [image]))).toEqual({ text: "cells" });
    expect(fromEvent(data("", [image, new File(["x"], "a.txt", { type: "text/plain" })]))).toEqual({ images: [image] });
    expect(fromEvent(data("", []))).toBeUndefined();
  });
  it("names an image after the moment", () => {
    expect(pasteName(new Date(2026, 11, 3, 4, 5, 6))).toMatch(/^portal-paste-20261203-040506-[0-9a-f]{6}\.png$/);
  });
});

describe("a command that waits for the shell", () => {
  it("knows questions from prompts", () => {
    for (const line of ["john@nas's password: ", "Enter passphrase for key '/x': ", "Verification code: ", "(yes/no/[fingerprint])? "]) expect(isQuestion(line)).toBe(true);
    for (const line of ["john@nas:~$ ", "~/code/token ❯ ", "root@pin# ", "password-store git:(main) $ "]) expect(isQuestion(line)).toBe(false);
  });
  it("is typed once, after the password", async () => {
    vi.useFakeTimers();
    const term = new Terminal({ allowProposedApi: true }), send = vi.fn(), done = vi.fn();
    runWhenReady(term, "uptime\n", send, done);
    const print = async (text: string) => { term.write(text); await vi.advanceTimersByTimeAsync(1000); };
    await print("john@nas's password: ");
    expect(send).not.toHaveBeenCalled();
    await print("\r\nWelcome\r\n\x1b[?2004hjohn@nas:~$ ");
    await print("more\r\n$ ");
    expect(send.mock.calls).toEqual([["uptime\r"]]);
    expect(done).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });
});

it("knows a refused sign-in from the last lines, also on a narrow screen", async () => {
  const after = async (output: string) => {
    const term = new Terminal({ cols: 45, rows: 10, allowProposedApi: true });
    await new Promise<void>((done) => term.write(output, done));
    return signInRefused(term);
  };
  expect(await after("john@denied.test: Permission denied (publickey,password).\r\n")).toBe(true);
  expect(await after("Received disconnect from 10.0.0.1 port 22:2: Too many authentication failures\r\nDisconnected from 10.0.0.1 port 22\r\n")).toBe(true);
  expect(await after("Permission denied (publickey).\r\n" + "$ ls\r\n".repeat(8) + "logout\r\n")).toBe(false);
});

describe("the size of a terminal, from its output", () => {
  it("follows the cursor", () => {
    expect(extent(bytes("\x1b[?1049h\x1b[1;50r\x1b[50;120H~\x1b[3;1Hab"))).toEqual({ cols: 120, rows: 50 });
    expect(extent(bytes("\x1b[999;999H\x1b[6n"))).toEqual({ cols: 0, rows: 0 });
  });
  it("takes the longest line, without colours and titles", () => {
    expect(extent(bytes("\x1b]0;a very long window title\x07\x1b[1;32mhé\x1b[0m\r\nabcd\r\n")).cols).toBe(4);
    expect(extent(bytes(`%${" ".repeat(99)}\r \r$ `)).cols).toBe(100);
  });
});
