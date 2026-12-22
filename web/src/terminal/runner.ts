import type { Terminal } from "@xterm/xterm";

/** The line asks for a secret or a decision, not for a command. */
export const isQuestion = (line: string): boolean =>
  /(password|passphrase|passcode|verification|one-time|\botp|token|\bpin\b|\bcode\b|yes\/no)[^$#%>]*[:?)\]]\s*$/i.test(line);

/** ssh says so on its last lines, before the session ends. */
export function signInRefused(term: Terminal): boolean {
  const buffer = term.buffer.active, end = buffer.baseY + buffer.cursorY;
  let text = "";
  for (let row = Math.max(0, end - 7); row <= end; row++) {
    const line = buffer.getLine(row);
    text += (line?.isWrapped ? "" : "\n") + (line?.translateToString(!buffer.getLine(row + 1)?.isWrapped) ?? "");
  }
  return /Permission denied \([\w,-]+\)|Too many authentication failures/.test(text);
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
