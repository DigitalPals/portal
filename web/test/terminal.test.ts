import { Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
vi.mock("../src/ui/toast", () => ({ toast: vi.fn() }));
import { extent } from "../src/terminal/bytes";
import { cleanPaste, clipboardText, fromEvent, pasteName } from "../src/terminal/clipboard";
import { functionKey, longKeys, withModifiers } from "../src/terminal/keys";
import { allowed, findAddresses, onHost, plainAddress } from "../src/terminal/links";
import { endOf, isQuestion, runWhenReady } from "../src/terminal/runner";
import { answerPrograms } from "../src/terminal/signals";
import { change } from "../src/terminal/typing";
import { toast } from "../src/ui/toast";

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
  it("takes localhost for the machine of the terminal", () => {
    expect(onHost("http://localhost:5173/app?a=1#b", "192.0.2.40")).toBe("http://192.0.2.40:5173/app?a=1#b");
    expect(onHost("https://127.0.0.1:8443/", "web-1.example.net")).toBe("https://web-1.example.net:8443/");
    expect(onHost("http://0.0.0.0:3000", "web-1")).toBe("http://web-1:3000/");
    expect(onHost("http://[::1]:3000/", "fe80::1%eth0")).toBe("http://[fe80::1]:3000/");
    expect(onHost("http://portal.localhost:8080/", "web-1")).toBe("http://web-1:8080/");
    // Portal's own server is "localhost" to Portal, and has another name in the browser.
    vi.stubGlobal("location", new URL("https://portal.example.ts.net/"));
    expect(onHost("http://localhost:3000/", "127.0.0.1")).toBe("http://portal.example.ts.net:3000/");
    for (const other of ["https://example.com/localhost", "https://localhost.example.com/", "mailto:me@localhost"]) expect(onHost(other, "web-1")).toBe(other);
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
  it("adds them to the other keys of the bar", () => {
    expect(press(functionKey(1), true, false)).toBe("\x1b[1;5P");
    expect(press(functionKey(5), false, true)).toBe("\x1b[15;3~");
    expect(press("\x1b[6~", true, true)).toBe("\x1b[6;7~");
    expect(press("\x1b[H", true, false)).toBe("\x1b[1;5H");
  });
  it("knows the twelve function keys", () => {
    expect(Array.from({ length: 12 }, (_, at) => functionKey(at + 1).slice(1)).join(" ")).toBe("OP OQ OR OS [15~ [17~ [18~ [19~ [20~ [21~ [23~ [24~");
  });
});

describe("Shift+Enter", () => {
  const after = async (...output: string[]) => {
    const term = new Terminal({ allowProposedApi: true }), keys = longKeys(term);
    const seen: (string | undefined)[] = [];
    for (const text of output) { await new Promise<void>((done) => term.write(text, done)); seen.push(keys.shiftEnter()); }
    return seen;
  };
  it("stays a plain Enter for a program that did not ask", async () => {
    expect(await after("$ ", "\x1b[?2004h\x1b[?1u\x1b[?u")).toEqual([undefined, undefined]);
  });
  it("takes the form that the program asked for, until it leaves", async () => {
    // Codex, and a program inside it.
    expect(await after("\x1b[>4;0m\x1b[>7u", "\x1b[>0u", "\x1b[<u", "\x1b[<1u", "\x1b[<9u")).toEqual(["\x1b[13;2u", undefined, "\x1b[13;2u", undefined, undefined]);
    // fish sets flags on what is there.
    expect(await after("\x1b[=5u", "\x1b[=1;3u", "\x1b[=1;2u")).toEqual(["\x1b[13;2u", undefined, "\x1b[13;2u"]);
    expect(await after("\x1b[>4;2m", "\x1b[>4m", "\x1b[>4;1m\x1bc")).toEqual(["\x1b[27;2;13~", undefined, undefined]);
  });
  it("is Escape with Enter for a coding agent that says who it is", async () => {
    expect(await after("\x1b]7501;?\x1b\\", "\x1b]7501;state=idle:app=claude-code\x1b\\", "\x1b]7501;state=clear:id=helper\x07", "\x1b]7501;state=clear\x07")).toEqual([undefined, "\x1b\r", "\x1b\r", undefined]);
    expect(await after("\x1b]7501;state=working:app=claude-code\x07", "\x1b]133;A\x07$ ")).toEqual(["\x1b\r", undefined]);
  });
});

describe("typing on a phone keyboard", () => {
  const count = (text: string) => [...text.replace(/[\p{M}\u200d\ufe0f]/gu, "")].length;
  const line = (text: string) => { const caret = text.indexOf("|"); return caret < 0 ? { text, caret: count(text) } : { text: text.replace("|", ""), caret: count(text.slice(0, caret)) }; };
  const steps = (count: number) => (count < 0 ? "<" : ">").repeat(Math.abs(count));
  const typed = (from: string, to: string) => { const { walk, removed, added, after } = change(line(from), line(to)); return steps(walk) + "⌫".repeat(removed) + added + steps(after); };
  it("sends each letter once, and only what a suggestion changes", () => {
    expect(typed("", "l")).toBe("l");
    expect(typed("the quick brpw", "the quick brown")).toBe("⌫⌫own");
    expect(typed("the quick brown", "the quick brown ")).toBe(" ");
    expect(typed("teh", "the")).toBe("⌫⌫he");
    expect(typed("same", "same")).toBe("");
  });
  it("rubs out letters and whole words", () => {
    expect(typed("git push", "git pus")).toBe("⌫");
    expect(typed("git push", "git ")).toBe("⌫⌫⌫⌫");
    expect(typed("ok 👍🏽é", "ok ")).toBe("⌫⌫⌫");
    // What has no width goes with the sign before it, as in a shell.
    expect(typed("a ❤️", "a ")).toBe("⌫");
    expect(typed("cafe\u0301", "caf")).toBe("⌫");
    expect(typed("👩‍💻", "")).toBe("⌫⌫");
  });
  it("needs no arrow keys at the end of the line, also when the ends look alike", () => {
    expect(typed("cat", "coat")).toBe("⌫⌫oat");
  });
  it("follows the caret into the line and types there", () => {
    expect(typed("hello wrld", "hello w|rld")).toBe("<<<");
    expect(typed("hello w|rld", "hello wo|rld")).toBe("o");
    expect(typed("hello wo|rld", "hello w|rld")).toBe("⌫");
    expect(typed("a|bc", "abc|")).toBe(">>");
    // A suggestion for the word under the caret.
    expect(typed("git psuh| origin", "git push| origin")).toBe("⌫⌫⌫ush");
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
    expect(fromEvent(data("", [image, image]))).toEqual({ images: [image, image] });
    // Together with another file a picture is a file too: they go to a folder.
    const files = [image, new File(["x"], "a.txt", { type: "text/plain" })];
    expect(fromEvent(data("", files))).toEqual({ files });
    expect(fromEvent(data("", []))).toBeUndefined();
  });
  it("leaves out folders, which browsers list as files, and says so", () => {
    const file = new File(["x"], "a.txt"), item = (isDirectory: boolean) => ({ kind: "file", webkitGetAsEntry: () => ({ isDirectory }), getAsFile: () => (isDirectory ? new File([], "folder") : file) });
    const data = (...items: object[]) => ({ getData: () => "", files: [], items: [{ kind: "string" }, ...items] }) as unknown as DataTransfer;
    expect(fromEvent(data(item(false)))).toEqual({ files: [file] });
    expect(toast).not.toHaveBeenCalled();
    expect(fromEvent(data(item(true), item(false)))).toEqual({ files: [file] });
    expect(fromEvent(data(item(true)))).toBeUndefined();
    expect(toast).toHaveBeenCalledTimes(2);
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

describe("what programs say about themselves", () => {
  const terminal = () => {
    const term = new Terminal({ allowProposedApi: true }), state = { past: false, sent: [] as string[] };
    answerPrograms(term, { send: (data) => state.sent.push(data), past: () => state.past });
    const write = (text: string) => new Promise<void>((done) => term.write(text, done));
    return { term, state, write };
  };
  const QUESTION = "\x1b]7501;?\x1b\\";
  it("answers whether it understands them, but not for old output", async () => {
    const { state, write } = terminal();
    await write(QUESTION);
    expect(state.sent).toEqual(["\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\"]);
    state.past = true;
    await write(QUESTION);
    expect(state.sent).toHaveLength(1);
  });
  it("answers no reports and shows none of them", async () => {
    const { term, state, write } = terminal();
    await write(["7501;state=working:app=codex", "7;file://h/srv", "9;Hello", "99;i=1;Hello", "133;A;click_events=1", "133;C;cmdline_url=ls", "777;notify;a;b"].map((text) => `\x1b]${text}\x07`).join("") + "ok");
    expect(term.buffer.active.getLine(0)!.translateToString(true)).toBe("ok");
    expect(state.sent).toEqual([]);
  });
});

it("knows from the last lines why a session ended, also on a narrow screen", async () => {
  const after = async (output: string) => {
    const term = new Terminal({ cols: 45, rows: 10, allowProposedApi: true });
    await new Promise<void>((done) => term.write(output, done));
    return endOf(term);
  };
  expect(await after("john@denied.test: Permission denied (publickey,password).\r\n")).toBe("refused");
  expect(await after("Received disconnect from 10.0.0.1 port 22:2: Too many authentication failures\r\nDisconnected from 10.0.0.1 port 22\r\n")).toBe("refused");
  expect(await after("Permission denied (publickey).\r\n" + "$ ls\r\n".repeat(8) + "logout\r\n")).toBe("exit");
  expect(await after("$ sleep 999\r\nTimeout, server a-host-with-a-long-name.example.net not responding.\r\n")).toBe("lost");
  expect(await after("client_loop: send disconnect: Broken pipe\r\n")).toBe("lost");
  expect(await after("Read from remote host 10.0.0.1: Connection reset by peer\r\nConnection to 10.0.0.1 closed.\r\n")).toBe("lost");
  expect(await after("$ sudo reboot\r\nConnection to 10.0.0.1 closed by remote host.\r\nConnection to 10.0.0.1 closed.\r\n")).toBe("closed");
  expect(await after("$ exit\r\nlogout\r\nConnection to 10.0.0.1 closed.\r\n")).toBe("exit");
  // It writes behind the prompt where the shell was waiting, and behind what somebody had typed there.
  expect(await after("john@web-1:~$ Timeout, server 127.0.0.1 not responding.\r\n")).toBe("lost");
  expect(await after("$ sudo rebTimeout, server 10.0.0.1 not responding.\r\n")).toBe("lost");
  expect(await after("$ Connection to 10.0.0.1 closed by remote host.\r\nConnection to 10.0.0.1 closed.\r\n")).toBe("closed");
  expect(await after("$ client_loop: send disconnect: Broken pipe\r\n")).toBe("lost");
  // Not what a program printed before the shell ended.
  expect(await after("$ ./watch\r\nTimeout, server 10.0.0.9 not responding.\r\n$ exit\r\nConnection to 10.0.0.1 closed.\r\n")).toBe("exit");
  expect(await after("$ curl http://10.0.0.9\r\ncurl: (28) Connection timed out after 5000 milliseconds, server 10.0.0.9 not responding\r\n$ exit\r\nConnection to 10.0.0.1 closed.\r\n")).toBe("exit");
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
