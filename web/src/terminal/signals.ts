import type { Terminal } from "@xterm/xterm";

/**
 * Programs ask whether the terminal understands what they say about themselves. The
 * server reads what they say; this only answers. `past`: old output is being shown, and
 * nothing in it may be answered.
 */
export function answerPrograms(_term: Terminal, _io: { send(data: string): void; past(): boolean }): void {}
