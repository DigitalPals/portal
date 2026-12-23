import type { Terminal } from "@xterm/xterm";

/** The states and kinds of revision 0.4: https://www.superlogical.com/rex/docs/build/program-status */
const ANSWER = "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";

/**
 * Programs ask whether the terminal understands what they say about themselves. The
 * server reads what they say; this only answers. `past`: old output is being shown, and
 * nothing in it may be answered.
 */
export function answerPrograms(term: Terminal, io: { send(data: string): void; past(): boolean }): void {
  term.parser.registerOscHandler(7501, (data) => {
    // Programs such as Claude Code say nothing about themselves without this answer.
    if (data.trim() === "?" && !io.past()) io.send(ANSWER);
    return true;
  });
  // The folder, notifications, the marks around commands. xterm.js does not know them.
  for (const code of [7, 9, 99, 133, 777]) term.parser.registerOscHandler(code, () => true);
}
