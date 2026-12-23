import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beforeCursor, passwordQuestion, watchQuestions, type PasswordQuestion } from "../src/terminal/question";
import { isQuestion } from "../src/terminal/runner";

const machine = { username: "john", hostname: "10.0.0.5", port: 22 };
const ask = (line: string, at = machine) => passwordQuestion(line, at);
const here = { kind: "password", elsewhere: false }, passphrase = { kind: "passphrase", elsewhere: false };

describe("a question for a password", () => {
  it.each([
    // sudo, su, doas and login
    "[sudo] password for john: ", "[sudo] password for john:", "[sudo: authenticate] Password: ", "Password: ", "Password:", "password: ",
    "doas (john@web) password: ", "Password for root: ", "[sudo] password for root: ", "john's password: ",
    // ssh to this machine, also when the host words the question
    "john@10.0.0.5's password: ", "(john@10.0.0.5) Password: ", "(john@10.0.0.5) Password for john: ",
    // other programs
    "Enter password: ", "Enter password for user root: ", "Password for user postgres: ", "BECOME password: ", "SSH password: ", "Vault password: ", "Current password: ", "(current) UNIX password: ",
    "New password: ", "Retype new password: ", "Password (again): ", "Enter the root password: ", "Please enter your password: ", "Password for admin (will be hidden): ", "Sorry, wrong password. Password: ",
    // Dutch
    "[sudo] wachtwoord voor john: ", "Wachtwoord: ", "Huidig wachtwoord: ", "Voer het wachtwoord in voor john: ", "Geef wachtwoord op: ", "Rootwachtwoord: ",
    // German
    "[sudo] Passwort für john: ", "Passwort: ", "Kennwort: ", "Bitte Passwort eingeben: ", "Geben Sie das Passwort ein: ", "Root-Passwort: ", "Benutzerkennwort: ",
    // French, with the spaces that stand before a colon there
    "[sudo] Mot de passe de john : ", "Mot de passe : ", "Mot de passe\u00a0: ", "Mot de passe\u202f:", "Entrez votre mot de passe : ", "Nouveau mot de passe : ", "Mot de passe de l'utilisateur : ",
    // Names that sound like something else
    "[sudo] password for code: ", "[sudo] password for pin: ", "Password for user token: ", "[sudo] wachtwoord voor code: ", "[sudo] Mot de passe de code : ",
    // In tmux, with another pane on the left
    "12:01 build ok   │[sudo] password for john: ",
  ])("%j", (line) => {
    expect(ask(line)).toEqual(here);
    expect(isQuestion(line)).toBe(true);
  });

  it.each([
    "Enter passphrase for key '/home/john/.ssh/id_ed25519': ", "Enter passphrase for key '/run/portal/web-identities/0f.key': ", "Enter passphrase for /home/john/.ssh/id_rsa: ", "Enter PEM pass phrase:", "Enter pass phrase for server.key:",
    "Please enter passphrase for disk Samsung SSD (luks-42): ", "Enter passphrase for /dev/sda2: ", "Passphrase: ", "Voer de wachtwoordzin in voor '/x': ", "Wachtzin: ", "Geben Sie die Passphrase ein: ", "Saisissez la phrase de passe pour la clé : ",
    // A path with any word in it
    "Enter passphrase for key '/home/john/token/code pin': ", "Enter passphrase for /srv/otp/code: ",
  ])("%j is about a key or a disk", (line) => { expect(ask(line)).toEqual(passphrase); expect(isQuestion(line)).toBe(true); });

  it.each([
    "root@10.0.0.5's password: ", "john@db-1's password: ", "john@10.0.0.50's password: ", "(john@db-1) Password: ", "john@[10.0.0.5]:2222's password: ",
    "Password for john@EXAMPLE.COM: ", "Password for 'https://john@github.com': ", "Mot de passe de john@EXAMPLE.COM : ",
    // Dressed up as this machine
    "john@10.0.0.5@evil's password: ", "x john@10.0.0.5's password: ",
  ])("%j is about something else than this machine", (line) => expect(ask(line)).toMatchObject({ kind: "password", elsewhere: true }));

  it("knows this machine by the name that ssh uses", () => {
    expect(ask("john@[10.0.0.5]:2222's password: ", { ...machine, port: 2222 })).toEqual(here);
    expect(ask("john@10.0.0.5's password: ", { ...machine, port: 2222 })).toMatchObject({ ...here, elsewhere: true });
    expect(ask("john@Web-1.example.net's password: ", { ...machine, hostname: "web-1.EXAMPLE.net" })).toEqual(here);
    expect(ask("John Smith@nas's password: ", { username: "John Smith", hostname: "nas", port: 22 })).toEqual(here);
    expect(ask("john@fe80::1%eth0's password: ", { ...machine, hostname: "fe80::1%eth0" })).toEqual(here);
    expect(ask(`${"a".repeat(30)}@nas's password: `, { username: "a".repeat(40), hostname: "nas", port: 22 })).toEqual(here);
  });
});

// From the translations of Linux-PAM, sudo, shadow, cryptsetup, util-linux and wget.
describe("the words of real programs", () => {
  it.each([
    "john's wachtwoord: ", "Wachtwoord van john: ", "Oud wachtwoord: ", "Nieuw wachtwoord herhalen: ", "Nieuw wachtwoord bevestigen: ", "Voer wachtwoord nogmaals in: ", "Voer het te wijzigen wachtwoord in: ", "Typ het rootwachtwoord om in te loggen: ", "Wachtwoord voor gebruiker john: ",
    "john's Passwort: ", "Passwort von john: ", "Altes Passwort: ", "Geben Sie das aktuelle Passwort ein: ", "Geben Sie das neue Passwort erneut ein: ", "Passwort wiederholen: ", "Root-Passwort zur Anmeldung eingeben:", "Passwort für »john« eingeben: ", "Passwort für Benutzer john: ",
    "Mot de passe actuel\u00a0: ", "Ancien mot de passe\u00a0: ", "Retapez le nouveau mot de passe\u00a0: ", "Réentrez le nouveau mot de passe\u00a0: ", "Donnez le mot de passe du superutilisateur pour la connexion\u00a0: ", "Mot de passe pour l’utilisateur john\u00a0: ",
  ])("%j", (line) => expect(ask(line)).toEqual(here));
  it.each([
    "Voer wachtwoordzin in: ", "Passphrase eingeben: ", "Passphrase bestätigen: ", "Geben Sie die Passphrase für »/dev/sda2« ein: ", "Geben Sie die neue Passphrase für das Schlüsselfach ein: ",
    "Saisissez la phrase secrète pour /dev/sda2\u00a0: ", "Vérifiez la phrase secrète\u00a0: ", "Entrez une phrase secrète existante\u00a0: ", "Entrez une nouvelle phrase secrète pour l'emplacement de clé\u00a0: ",
  ])("%j", (line) => expect(ask(line)).toEqual(passphrase));
  it.each(["Passwort von john@db-1: ", "mot de passe de john@db-1\u00a0: ", "Wachtwoord voor 'https://john@host': ", "Passwort für Benutzer »https://john@host«: "])("%j is about something else", (line) => expect(ask(line)?.elsewhere).toBe(true));
  // They say something, in front of a value.
  it.each([
    "Last password change\t\t\t\t\t: ", "Password expires\t\t\t\t\t: ", "Password inactive\t\t\t\t\t: ", "Laatste wachtwoordverandering\t\t: ", "Wachtwoord vervalt\t\t: ", "Wachtwoord niet actief\t\t: ", "Letzte Passwortänderung\t\t: ", "Passwort läuft ab\t\t: ", "Passwort inaktiv\t\t: ",
    "Le mot de passe expire\t\t: ", "Mot de passe inactif\t\t: ", "LUKS passphrase in packet is invalid: ", "LUKS wachtzin in pakket is ongeldig: ",
  ])("%j", (line) => expect(ask(line)).toBeUndefined());
});

describe("no question for a password", () => {
  it.each([
    // Something that is new every time
    "Verification code: ", "One-time password: ", "One-time password (OATH) for `john': ", "Password + OTP: ", "Password (OTP): ", "Password & verification code: ", "Enter your one time password: ", "Passcode: ", "Passcode or option (1-3): ",
    "PIN: ", "Enter PIN for smart card: ", "Enter PIN or password: ", "Password or token: ", "Token: ", "Enter SMS code: ", "YubiKey for `john': ", "Eenmalig wachtwoord: ", "Einmalpasswort: ", "Mot de passe à usage unique : ", "2FA password: ",
    // A decision
    "Are you sure you want to continue connecting (yes/no/[fingerprint])? ", "Change the password (y/n): ", "Reset password for john? [y/N] ", "Do you want to change your password? ", "Show the password [Y/n]: ", "Password? ",
    // About a password
    "Password length: ", "Password file: ", "Password hint: ", "Password expires in: ", "Last password change: ", "The password for john is: ", "Das Passwort für john ist: ", "Your new password is: ", "Incorrect password. Try again: ", "Password updated successfully", "Password: hunter2", "password accepted",
    // Shells and commands
    "john@web:~$ ", "john@web:~$ echo password: ", "~/src ❯ grep -r password: ", "root@web# mysql -p password: ", "PS C:\\Users\\john> password: ", "➜  ~ password: ", "password-store git:(main) $ ", "> password: ", "username: ", "login: ", "Username for 'https://github.com': ",
    // Files
    "db_password: ", "spring.datasource.password: ", "password = ", "export PASSWORD=", '"password": ', "user=john password: ", "{ password: ",
    // Nothing, and far too much
    "", ":", " : ", "x".repeat(300) + " password: ", "Password",
  ])("%j", (line) => expect(ask(line)).toBeUndefined());

  it("does not take long on a line that is made to be slow", () => {
    const begin = performance.now();
    for (const line of ["(".repeat(299) + ":", "a@".repeat(149) + ":", "'\"`".repeat(99) + ":", " (a)".repeat(74) + ":", "password".repeat(37) + ":", "/".repeat(299) + ":", "│".repeat(100_000) + ":", " for".repeat(74) + ":", "password" + " (".repeat(140) + ":"]) ask(line);
    expect(performance.now() - begin).toBeLessThan(200);
  });
});

describe("a terminal that is watched", () => {
  let term: Terminal, seen: (PasswordQuestion | undefined)[], watch: ReturnType<typeof watchQuestions>;
  const last = () => seen.at(-1);
  const print = async (text: string, wait = 200) => { term.write(text); await vi.advanceTimersByTimeAsync(wait); };
  const type = async (text: string) => { term.input(text); await vi.advanceTimersByTimeAsync(20); };
  beforeEach(() => {
    vi.useFakeTimers();
    term = new Terminal({ cols: 45, rows: 6, scrollback: 20, allowProposedApi: true });
    seen = [];
    let gone = false;
    watch = watchQuestions(term, machine, (question) => seen.push(question), { gone: () => gone, go: () => { gone = true; } });
  });
  afterEach(() => { watch.stop(); term.dispose(); vi.useRealTimers(); });

  it("says when a question comes and goes", async () => {
    await print("john@10.0.0.5's password: ");
    expect(seen).toEqual([here]);
    expect(watch.check(last()!)).toBe(true);
    await print("\r\nWelcome\r\njohn@web:~$ ");
    expect(seen).toEqual([here, undefined]);
    expect(watch.check(seen[0]!)).toBe(false);
  });

  it("does not trust any question once somebody went on to another machine", async () => {
    await print("[sudo] password for john: ");
    expect(last()).toEqual({ kind: "password", elsewhere: false });
    await type("\r");
    // git asks about a service, and the shell stays where it is.
    await print("\r\nPassword for 'https://john@github.com': ");
    expect(last()).toEqual({ kind: "password", elsewhere: true });
    await type("\r");
    await print("\r\n[sudo] password for john: ");
    expect(last()).toEqual({ kind: "password", elsewhere: false });
    await type("\r");
    await print("\r\njohn@web:~$ ssh nas\r\njohn@nas's password: ");
    expect(last()).toMatchObject({ kind: "password", elsewhere: true });
    await type("\r");
    // The same words as before, but who asks?
    await print("\r\n[sudo] password for john: ");
    expect(last()).toEqual({ kind: "password", elsewhere: true });
    expect(watch.check(last()!)).toBe(true);
  });

  it("waits a moment, because a program can go on", async () => {
    await print("Generated password: ", 100);
    await print("x7!kQ\r\n$ ");
    expect(seen).toEqual([]);
    await print("\r\nPassword: ", 100);
    expect(seen).toEqual([]);
    await print("", 100);
    expect(seen).toEqual([here]);
  });

  it("reads a question over several rows", async () => {
    await print("Enter passphrase for key '/home/john/.ssh/a-long-name/id_ed25519_work_laptop_2026': ");
    expect(term.buffer.active.cursorY).toBeGreaterThan(0);
    expect(last()).toEqual(passphrase);
    await print("\x1b[2J\x1b[H" + "[sudo] password for john: ".padStart(45, "."), 300);
    expect(beforeCursor(term)).toHaveLength(45);
  });

  it("sees the next question as another one, also with the same words", async () => {
    await print("[sudo] password for john: ");
    const first = last()!;
    watch.answered();
    expect(last()).toBeUndefined();
    expect(watch.check(first)).toBe(false);
    // In one piece, as it arrives over a slow connection.
    await print("\r\nSorry, try again.\r\n[sudo] password for john: ");
    expect(last()).toEqual(here);
    expect(last()).not.toBe(first);
    expect(watch.check(first)).toBe(false);
    expect(watch.check(last()!)).toBe(true);
  });

  it("is quiet while the owner types the answer, and offers the next time", async () => {
    await print("[sudo] password for john: ");
    await type("h");
    expect(last()).toBeUndefined();
    await print("\x1b[?25h");
    expect(last()).toBeUndefined();
    await type("unter2\r");
    await print("\r\nSorry, try again.\r\n[sudo] password for john: ");
    expect(last()).toEqual(here);
  });

  it("does not take typed text for a question", async () => {
    await print("$ cat > notes\r\n");
    for (const key of "password: ") { await type(key); await print(key); }
    expect(seen).toEqual([]);
    // With Enter behind it the program below may ask.
    await type("\r");
    await print("\r\nPassword: ");
    expect(seen).toEqual([here]);
  });

  it("does not need to see the Enter of a snippet", async () => {
    await print("john@web:~$ ");
    await type("\x1b[200~sudo ls\x1b[201~");
    await print("sudo ls");
    await print("\r\n[sudo] password for john: ");
    expect(seen).toEqual([here]);
  });

  it("takes no notice of what the terminal and the mouse say", async () => {
    await print("Password: ");
    for (const report of ["\x1b[I", "\x1b[O", "\x1b[?62;4c", "\x1b[12;40R", "\x1b[<35;10;5M", "\x1b[M !!", "\x1b[?2026;2$y", "\x1b]10;rgb:ff/ff/ff\x07"]) await type(report);
    expect(seen).toEqual([here]);
    await type("\x1b[A");
    expect(last()).toBeUndefined();
  });

  it("does not offer when there is text behind the cursor", async () => {
    await print("password: hunter2\x1b[7D");
    expect(seen).toEqual([]);
    await print("\r\nleft │[sudo] password for john:      │ right\x1b[13D");
    expect(last()).toEqual(here);
  });

  it("keeps the question while other parts of the screen change", async () => {
    for (let tick = 0; tick < 12; tick++) await print(`\x1b[s\x1b[1;1Htick ${tick}\x1b[u${tick ? "" : "\x1b[5;1HPassword: "}`, 50);
    expect(seen).toEqual([here]);
  });

  it("goes on when old lines are thrown away", async () => {
    await print("line\r\n".repeat(60));
    for (let turn = 0; turn < 3; turn++) {
      await print("[sudo] password for john: ");
      expect(last()).toEqual(here);
      watch.answered();
      await print("\r\n");
    }
    expect(seen).toHaveLength(6);
  });
});
