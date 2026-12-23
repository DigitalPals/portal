import type { Terminal } from "@xterm/xterm";
import { passwordQuestion } from "./question";

/** The line asks for a secret or a decision, not for a command. Without knowing which machine it is, any will do. */
export const isQuestion = (line: string): boolean => passwordQuestion(line) !== undefined ||
  /(password|passphrase|passcode|verification|one-time|\botp|token|\bpin\b|\bcode\b|yes\/no)[^$#%>]*[:?)\]]\s*$/i.test(line);

/**
 * refused: the host did not accept the sign-in. lost: it stopped answering. closed: it ended the
 * connection itself, as in a restart. exit: the shell ended.
 */
export type End = "refused" | "lost" | "closed" | "exit";

// The words of ssh itself. It writes them where the cursor is, so mostly behind a prompt.
const REFUSED = /Permission denied \([\w,-]+\)|Too many authentication failures/;
const SAYS: [End, RegExp][] = [
  ["lost", /(?:Timeout, server \S+ not responding\.|client_loop: send disconnect: .+|Read from remote host \S+ .+|Connection reset by .+|ssh_dispatch_run_fatal: .+(?:Broken pipe|Connection (?:timed out|reset).*))$/],
  ["closed", /(?:Connection to \S+ closed by remote host\.|Connection closed by \S+.*)$/],
];

/**
 * Why a session ended. ssh says so on its last line, which can be wrapped on a small screen. Only
 * "Connection to web-1 closed." can come after it. A program can print the same words, but not as its last.
 */
export function endOf(term: Terminal): End {
  const buffer = term.buffer.active, last: string[] = [];
  let line = "";
  for (let row = buffer.baseY + buffer.cursorY; row >= 0 && last.length < 3; row--) {
    const now = buffer.getLine(row);
    line = (now?.translateToString(!buffer.getLine(row + 1)?.isWrapped) ?? "") + line;
    if (now?.isWrapped) continue;
    if (line.trim()) last.unshift(line.trimEnd());
    line = "";
  }
  if (REFUSED.test(last.join("\n"))) return "refused";
  const words = last.findLast((text) => !/^(?:Shared c|C)onnection to \S+ closed\.$/.test(text)) ?? "";
  return SAYS.find(([, pattern]) => pattern.test(words))?.[0] ?? "exit";
}

/**
 * Type a command once the shell waits for one: output has stopped and the cursor is
 * not behind a password prompt. Returns a function that gives up.
 */
export function runWhenReady(term: Terminal, command: string, send: (data: string) => void, done: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = () => {
    const buffer = term.buffer.active;
    const line = buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true, 0, buffer.cursorX) ?? "";
    if (isQuestion(line) || (!line.trim() && !term.modes.bracketedPasteMode)) return;
    stop();
    const text = command.replace(/\r?\n/g, "\r").replace(/\r+$/, "");
    // As one paste, so that the second line is not taken as the password the first one asks for.
    send(text.includes("\r") && term.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~\r` : text + "\r");
    done();
  };
  const wait = () => {
    clearTimeout(timer);
    // A shell that turns on bracketed paste says that it is reading a command line.
    timer = setTimeout(check, term.modes.bracketedPasteMode ? 60 : 400);
  };
  const listener = term.onWriteParsed(wait);
  const stop = () => { clearTimeout(timer); listener.dispose(); };
  return stop;
}
