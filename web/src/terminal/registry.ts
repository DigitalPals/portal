// What the rest of the app may ask an open terminal to do. Small on purpose: the
// terminal itself (TerminalDeck and everything under it) loads on first use.
export interface TerminalHandle {
  focus(): void;
  /**
   * Send text as if it was pasted (bracketed paste when the program asks for it). `run` presses
   * Enter behind it, also when several lines are confirmed first; nothing is sent when they are not.
   */
  paste(text: string, options?: { run?: boolean }): void;
  /** Put text where somebody is writing: in the text box when that is open, else as a paste. */
  put(text: string): void;
  /** Send raw input, for example "\x03" or a command followed by "\r". */
  send(data: string): void;
  openSearch(): void;
  copySelection(): Promise<boolean>;
  pasteClipboard(): Promise<void>;
  uploadImage(image: Blob): Promise<void>;
  /** Open the text box, for more than a word. */
  write(): void;
  /** Let the host accept this key from now on. Waits for the sign-in. */
  installKey(publicKey: string): Promise<void>;
  reconnect(): void;
  clear(): void;
}

const handles = new Map<string, TerminalHandle>();
export const registerTerminal = (id: string, handle: TerminalHandle): (() => void) => {
  handles.set(id, handle);
  return () => { if (handles.get(id) === handle) handles.delete(id); };
};
export const terminal = (id: string | undefined): TerminalHandle | undefined => (id ? handles.get(id) : undefined);
