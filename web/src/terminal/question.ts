import type { Terminal } from "@xterm/xterm";

// Whether the program in the terminal waits for a password, and for whose. All there is to go
// by is its last line, and any program can print anything. So a "yes" from here may only lead
// to an offer, never to an answer.

export interface PasswordQuestion {
  /** A passphrase belongs to a key or a disk, so the password of an account does not fit. */
  kind: "password" | "passphrase";
  /** It is, or can be, about another machine or service than the one that the terminal is connected to. */
  elsewhere: boolean;
  /** ssh asks it, on the way to another machine. */
  goesOn?: boolean;
}

/** The machine that the terminal is connected to. */
export interface Machine { username: string; hostname: string; port: number }

const PASSPHRASE = "pass ?phrase|wacht(?:woord)?zin|phrase (?:de passe|secrète)";
const PASSWORD = "password|wachtwoord|passwort|kennwort|mot de passe";
/** The words that can follow, for example "for john" or "eingeben". Any other noun makes it a question about something else, such as "Password length:". */
const GOES_ON = [
  "for|of|to|on|at|again|once more",
  "voor|van|op|in|om|opnieuw|nogmaals|invoeren|herhalen|bevestigen",
  "für|von|auf|zur|zum|ein|eingeben|erneut|wiederholen|bestätigen|noch einmal",
  "de|du|d['’]|des|pour|sur|à|actuel|existante?|administrateur|encore",
].join("|");
/** Nothing in it belongs to a command. German and Dutch glue words together, but "db_password:" is a line of a file. */
const QUESTION = new RegExp(`^([^$#%<>=;{}|\\\\❯➜»λ]*?)(?<![_.])(?:(${PASSPHRASE})|${PASSWORD})((?: ?\\([^()]*\\))*(?: (?:${GOES_ON})(?!\\p{L})[^$#%<>=;{}|]*)?) ?[:：]$`, "u");
/** Then it tells something, such as "The password for john is:". */
const TELLS = /\b(?:is|ist|est)\b/;
/** These want something that is new every time, or a decision. The vault has no answer to that. */
const OTHER = /one[- ]?time|single[- ]use|\b[th]?otp\b|\btokens?\b|\bcodes?\b|\bpin\b|\bpuk\b|passcode|verifi|authenticator|\b[2m]fa\b|\bsms\b|yubi|smart ?card|eenmalig|einmal|usage unique|jetable|\by(?:es)?\/no?\b|\bj\/n\b|\bo\/n\b/;
/** Longer than any question: a line of a file or of a log. */
const LONGEST = 300;

/** What the text before the cursor asks for. Undefined when that is no password. */
export function passwordQuestion(line: string, machine?: Machine): PasswordQuestion | undefined {
  // In tmux another pane can be on the left. In French a space that does not break stands before the colon.
  let text = line.slice(line.search(/[^│┃║]*$/)).replace(/\s+/g, " ").trim();
  if (text.length > LONGEST || !/[:：]$/.test(text)) return undefined;
  let elsewhere = false, goesOn = false;
  const about = (_: string, name: string) => { if (!isMachine(name, machine)) elsewhere = goesOn = true; return ""; };
  text = text
    // From ssh itself: "john@web's password:", or "(john@web) Password:" when the host words the question.
    .replace(/^(\S.*@\S+)'s (?=(?:old |new )?password:$)/i, about).replace(/^\((\S.*?@\S+)\) /, about)
    // The names of keys, files and services can hold any word.
    .replace(/'[^']*'|"[^"]*"|`[^'`]*['`]|‘[^’]*’|“[^”]*”|«[^»]*»|»[^«]*«/g, (name) => { elsewhere ||= name.includes("@"); return ""; })
    .replace(/(?<=^| )(?:~|\.{1,2})?\/\S*(?=[ :])/g, "")
    .replace(/\s+/g, " ").toLowerCase();
  const [found, before, passphrase, behind] = QUESTION.exec(text) ?? [];
  if (found === undefined) return undefined;
  // And so can the name of an account.
  const rest = behind!.replace(/^((?: ?\([^()]*\))* (?:for|of|voor|van|für|von|de|pour)(?: (?:user|gebruiker|benutzer|l['’]utilisateur))?) ([^\s(]+)/, (_, start: string, name: string) => { elsewhere ||= name.includes("@"); return start; });
  if (TELLS.test(rest) || OTHER.test(`${before} ${rest}`)) return undefined;
  return { kind: passphrase ? "passphrase" : "password", elsewhere, ...(goesOn ? { goesOn } : {}) };
}

/** ssh calls a host by the name that the server gave it, with the port when that is another one than 22. */
function isMachine(about: string, machine: Machine | undefined): boolean {
  if (!machine) return false;
  const at = about.lastIndexOf("@"), { username, hostname, port } = machine;
  // It cuts a long name off.
  return about.slice(0, at) === username.slice(0, 30) && about.slice(at + 1).toLowerCase() === (port === 22 ? hostname : `[${hostname}]:${port}`).slice(0, 128).toLowerCase();
}

/** The text before the cursor. A question that does not fit on one row goes on below. Undefined when there is also text behind it. */
export function beforeCursor(term: Terminal): string | undefined {
  const buffer = term.buffer.active;
  let row = buffer.baseY + buffer.cursorY;
  if (buffer.getLine(row)?.translateToString(true, buffer.cursorX).replace(/[│┃║].*$/, "").trim()) return undefined;
  let text = buffer.getLine(row)?.translateToString(false, 0, buffer.cursorX) ?? "";
  while (row > 0 && text.length <= LONGEST && buffer.getLine(row)?.isWrapped) text = (buffer.getLine(--row)?.translateToString(false) ?? "") + text;
  return text;
}

/** Answers of the terminal itself and the mouse. Nobody typed these. */
const REPORT = /^\x1b(?:\[(?:[IO]$|M|<|[?>=]?[\d;]*[cnRy]$|\?[\d;]*\$y$)|[\]P])/;
/** A program that goes on by itself was not asking. */
const QUIET = 150;

/**
 * Follows the last line of a terminal. `onChange` gets the question that the program waits at, a new object
 * for every question, and undefined as soon as it is gone. What the owner types on the line is no question:
 * someone who types "password:" in an editor is not asked for one, and whoever began to type the answer goes on.
 * `other`: once somebody went on to another machine from this terminal, every question can come from there.
 */
export function watchQuestions(term: Terminal, machine: Machine, onChange: (question: PasswordQuestion | undefined) => void, other: { gone(): boolean; go(): void }): { check(question: PasswordQuestion): boolean; answered(): void; stop(): void } {
  type Asked = { question: PasswordQuestion; text: string };
  let now: Asked | undefined;
  /** Seen, but the program may still go on. */
  let maybe: Asked | undefined;
  /** The line at the last key press. */
  let typed: { row: number; text: string } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const row = () => term.buffer.active.baseY + term.buffer.active.cursorY;
  const set = (next: Asked | undefined) => {
    clearTimeout(timer);
    maybe = undefined;
    if (next === now) return;
    now = next;
    onChange(next?.question);
  };
  const read = (): Asked | undefined => {
    const text = beforeCursor(term);
    if (text === undefined || (typed?.row === row() && text.startsWith(typed.text))) return undefined;
    const question = passwordQuestion(text, machine);
    if (question?.goesOn) other.go();
    return question && { question: { ...question, elsewhere: question.elsewhere || other.gone() }, text };
  };
  const look = () => {
    const next = read();
    // Other parts of the screen can change all the time, such as another pane.
    if (next && next.text === (now ?? maybe)?.text) return;
    set(undefined);
    if (!next) return;
    maybe = next;
    timer = setTimeout(() => set(next), QUIET);
  };
  const listeners = [
    term.onWriteParsed(look),
    term.onResize(look),
    term.onData((data) => {
      if (REPORT.test(data)) return;
      typed = /[\r\n]/.test(data) ? undefined : { row: row(), text: beforeCursor(term) ?? "" };
      set(undefined);
    }),
  ];
  look();
  return {
    /** Whether the program still waits at this question. */
    check: (question) => now?.question === question && read()?.text === now.text,
    /** The next question only counts when the program prints one. */
    answered: () => set(undefined),
    stop: () => { clearTimeout(timer); for (const listener of listeners) listener.dispose(); },
  };
}
