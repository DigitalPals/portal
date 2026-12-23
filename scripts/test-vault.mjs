// End-to-end check of keys and passwords in the vault, in a real Chromium browser against a
// real Portal server and a real SSH server: make a key, save a copy of it, put it on a host
// and sign in with it; keep a password, and fill it in where a program asks for one. And what
// must not happen: a password in a log, a second sign-in, or text in a shell that shows it.
//
//   npm ci --prefix web && npm run build --prefix web && cargo build -p portal
//   nix develop --command node scripts/test-vault.mjs target/debug/portal
//
// Needs sshd, ssh-agent, dtach and script (the Nix shell has them) and Chromium; CHROME sets
// its path. SHOTS=folder saves screenshots. Runs only local processes and removes their
// temporary directories. The SSH server gives everybody a home folder in there, so nothing
// touches the keys of whoever runs this.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { openChromium, sleep } from "./chromium.mjs";

const PORTAL = process.argv[2] || "target/debug/portal";
const user = userInfo().username;
const freePort = () => new Promise((resolve) => { const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
const [port, sshPort] = [await freePort(), await freePort()];
const origin = `http://portal.localhost:${port}`, local = `http://127.0.0.1:${port}`;
// Not tmpdir(): the Nix shell's is too long for the path of a Unix socket.
const state = mkdtempSync("/tmp/pv-");
const home = join(state, "home of the owner"), ssh = join(state, "ssh"), downloads = join(state, "downloads");
const authorized = join(home, ".ssh/authorized_keys");
const env = { ...process.env, PORTAL_RUN_DIR: join(state, "run"), PORTAL_PUBLIC_URL: origin, SSH_AUTH_SOCK: join(state, "agent") };
delete env.SSH_ORIGINAL_COMMAND;
const PASSWORD = "Tr0ub4dor & drie, ünïcode";
let portal, sshd, agent, browser;
const check = (ok, message) => { if (!ok) throw new Error("FAILED: " + message); console.log("ok -", message); };
const js = JSON.stringify;
const tool = (name) => execFileSync("sh", ["-c", `command -v ${name}`]).toString().trim();
const stop = async (child) => { if (child && child.exitCode === null) { const gone = new Promise((resolve) => child.once("exit", resolve)); child.kill("SIGTERM"); await Promise.race([gone, sleep(5000)]); } };
const until = async (test, label, ms = 10000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const value = await test(); if (value) return value; } throw new Error(`timed out waiting for ${label}`); };

/** What signs in "the old way" is a key that only this server's own agent has. */
async function startAgent() {
  rmSync(env.SSH_AUTH_SOCK, { force: true });
  agent = spawn(tool("ssh-agent"), ["-D", "-a", env.SSH_AUTH_SOCK], { stdio: "ignore" });
  await until(() => existsSync(env.SSH_AUTH_SOCK), "the agent");
  execFileSync("ssh-add", ["-q", join(ssh, "old")], { env, stdio: "ignore" });
}

async function startSsh() {
  for (const dir of [home, ssh, downloads, join(home, "bin")]) mkdirSync(dir, { recursive: true });
  for (const name of ["host", "old"]) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", join(ssh, name)]);
  writeFileSync(join(ssh, "config"), `Port ${sshPort}\nListenAddress 127.0.0.1\nListenAddress 127.0.0.2\nHostKey ${join(ssh, "host")}\nPidFile none\nAuthorizedKeysFile ${join(ssh, "old.pub")} "${authorized}"\n`
    + `SetEnv "HOME=${home}"\nPasswordAuthentication yes\nKbdInteractiveAuthentication no\nUsePAM no\nStrictModes no\nAllowUsers ${user}\nLogLevel INFO\n`);
  await startAgent();
  const log = [];
  sshd = spawn(tool("sshd"), ["-D", "-e", "-f", join(ssh, "config")], { stdio: ["ignore", "ignore", "pipe"] });
  sshd.stderr.on("data", (data) => log.push(data.toString()));
  // Asks like sudo does, and says whether it liked the answer.
  const program = (name, text) => { writeFileSync(join(home, "bin", name), `#!/bin/sh\n${text}\n`); chmodSync(join(home, "bin", name), 0o755); };
  const ask = (question) => `stty -echo; printf '%s' "${question}"; IFS= read -r answer; stty echo; echo`;
  writeFileSync(join(home, "answer"), PASSWORD);
  program("ask-sudo", `${ask("[sudo] password for $USER: ")}\n[ "$answer" = "$(cat "$HOME/answer")" ] && echo "granted-$1" || echo "denied-$1"`);
  program("ask-hop", `${ask("root@db-1's password: ")}\n[ "$answer" = "$(cat "$HOME/answer")" ] && echo "granted-$1" || echo "denied-$1"`);
  program("ask-code", `${ask("Verification code: ")}\necho "code-$1"`);
  program("ask-sure", `printf 'Are you sure (yes/no)? '; read -r answer; echo "sure-$1"`);
  // Asks, and leaves the shell to read the answer.
  program("ask-trap", `printf '[sudo] password for %s: ' "$USER"; while [ ! -e "$HOME/go" ]; do sleep 0.1; done; echo; echo "gone-$1"`);
  return { signIns: () => log.join("").split("Accepted publickey").length - 1 };
}

async function startServer() {
  portal = spawn(PORTAL, ["--state-dir", join(state, "data"), "web", "--bind", `127.0.0.1:${port}`, "--public-url", origin], { env, stdio: ["ignore", "ignore", "inherit"] });
  return until(() => fetch(`${local}/api/info`).then((answer) => answer.json(), () => undefined), "the server");
}
/** Every file that Portal wrote, for what must not be in there. */
const written = (dir = join(state, "data")) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name)));

try {
  const host = await startSsh();
  await startServer();
  browser = await openChromium("--window-size=1280,800");
  const { page, evaluate, waitFor, navigate, addAuthenticator, anotherDevice, passkeys, problems } = browser;
  const shot = async (name) => { if (process.env.SHOTS) { await sleep(250); writeFileSync(join(process.env.SHOTS, `${name}.png`), Buffer.from((await page("Page.captureScreenshot")).data, "base64")); } };
  const find = (selector, text) => `[...document.querySelectorAll(${js(selector)})].findLast((node) => node.checkVisibility() && !node.disabled && [node.innerText, node.ariaLabel, node.title].some((name) => name?.trim().startsWith(${js(text)})))`;
  const click = async (text, selector = "button, a, label, [role=menuitem], [role=option]") => {
    const { x, y } = await waitFor(`(() => { const node = ${find(selector, text)}; if (!node) return; node.scrollIntoView({ block: "nearest" }); const box = node.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`, `"${text}" to click`);
    for (const type of ["mousePressed", "mouseReleased"]) await page("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  };
  const see = (text, ms) => waitFor(`document.body.innerText.includes(${js(text)})`, `"${text}"`, ms);
  const type = (text) => page("Input.insertText", { text });
  const press = async (key, windowsVirtualKeyCode, modifiers = 0, text) => { for (const kind of ["keyDown", "keyUp"]) await page("Input.dispatchKeyEvent", { type: kind, key, code: key, windowsVirtualKeyCode, modifiers, text: kind === "keyDown" ? text : undefined }); };
  const enter = () => press("Enter", 13, 0, "\r");
  const CTRL_SHIFT = 2 + 8;
  const field = async (label, value) => {
    await waitFor(`(() => { const label = ${find("label", label)}; const input = label && document.getElementById(label.htmlFor); if (!input) return; input.focus(); input.select?.(); return true; })()`, `the field "${label}"`);
    await type(value);
  };
  const choose = (label, text) => waitFor(`(() => { const label = ${find("label", label)}; const select = label && document.getElementById(label.htmlFor); const option = [...(select?.options ?? [])].find((node) => node.text === ${js(text)}); if (!option) return; select.value = option.value; select.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`, `"${text}" for "${label}"`);
  /** The terminal is a canvas, so read what the server recorded of the newest session. */
  const output = () => evaluate(`(async () => { const headers = { "X-Portal-Key": localStorage.getItem("portal.key") }; const { sessions } = await (await fetch("/api/sessions?active=true", { headers })).json(); const [newest] = sessions.sort((a, b) => b.created_at.localeCompare(a.created_at)); return newest ? (await fetch("/api/sessions/" + newest.session_id + "/output", { headers })).text() : ""; })()`);
  const printed = (text) => until(async () => (await output()).includes(text), `"${text}" in the terminal`);
  const run = async (command) => { await connected(); await type(command); await enter(); };
  /** What is typed before the tab loses its dot goes nowhere. */
  const connected = () => waitFor("document.activeElement?.classList.contains('xterm-helper-textarea') && !document.querySelector('.term:not([hidden]) :is(.term-cover, .term-pill, .term-ended)') && !document.querySelector('.tab[aria-selected=true] .dot[data-tone=warn]')", "a connected terminal with the focus", 20000);
  const offer = () => evaluate("document.querySelector('.term:not([hidden]) .fill-offer')?.innerText.replace(/\\s+/g, ' ')");
  const offered = (text) => until(async () => (await offer())?.includes(text), `the offer "${text}"`);
  const withdrawn = () => until(async () => (await offer()) === undefined, "the end of the offer");

  // 1. An owner with a passkey, and a host that signs in without a key of the vault.
  await addAuthenticator();
  const { token } = JSON.parse(execFileSync(PORTAL, ["--state-dir", join(state, "data"), "owner-setup", "--json", "--username", "e2e-owner"], { env }));
  await navigate(`${origin}/setup#token=${token}`);
  await waitFor("!document.getElementById('setup-form').hidden", "the setup form");
  await evaluate("document.getElementById('setup-button').click()");
  await see("Your passkey is ready.");
  const device = await anotherDevice(origin);
  const elsewhere = async (method, path, body) => { const response = await fetch(local + path, { method, headers: { ...device, "content-type": "application/json" }, body: body && js(body) }); return { status: response.status, body: response.status === 204 ? undefined : await response.json() }; };
  const profile = async () => (await elsewhere("GET", "/api/sync/v2")).body.services;
  problems.length = 0;
  passkeys.used = 0;
  await navigate(origin);
  await click("Sign in with passkey");
  await click("New host");
  await field("Address", `ssh ${user}@127.0.0.1 -p ${sshPort}`);
  await field("Name", "test server");
  await choose("Sign in with", "Password");
  check(await evaluate(`${find("label", "Password")} && [...document.querySelectorAll("select")].some((node) => node.selectedOptions[0]?.text === "I type it myself")`), "a host with a password is typed by hand unless it names one");
  await click("Save host");
  await waitFor("!document.querySelector('dialog[open]')", "the closed form");

  // 2. A key that this browser makes, with a copy that OpenSSH reads.
  await page("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  await click("Vault");
  await see("No keys yet");
  await click("Add key");
  await click("Make a new key");
  await field("Name", "john@portal");
  await click("Make key", "dialog button");
  await see("john@portal is in your vault");
  await shot("vault-1-key-made");
  await click("Save a copy of the key file");
  const copy = join(downloads, "john@portal");
  await until(() => existsSync(copy) && statSync(copy).size > 300, "the copy of the key");
  chmodSync(copy, 0o600);
  const [made] = (await until(async () => { const { keys } = (await profile()).vault.payload; return keys.length && keys; }, "the key on another device"));
  check(execFileSync("ssh-keygen", ["-y", "-f", copy]).toString().trim() === `${made.public_key} john@portal` && execFileSync("ssh-keygen", ["-lf", copy]).toString().includes(made.fingerprint), "ssh-keygen reads the copy, and it is the key in the vault");

  // 3. It goes onto the host over a terminal where the owner signs in as before.
  await click("Put on a host…");
  await type("test");
  await enter();
  await see("First connection to test server", 20000);
  check(!existsSync(join(home, ".ssh")), "nothing happens on the host before the owner has signed in");
  await click("Trust and connect");
  await see("The key john@portal is on test server.", 20000);
  await shot("vault-2-key-on-host");
  check(readFileSync(authorized, "utf8") === `${made.public_key} john@portal\n`, "the host has the public key, with the name of the key");
  check((statSync(join(home, ".ssh")).mode & 0o777) === 0o700 && (statSync(authorized).mode & 0o777) === 0o600, "and nobody else can read or change it there");
  check(host.signIns() === 1, "that took one sign-in");
  await until(async () => js((await profile()).hosts.payload.hosts[0].auth) === js({ type: "public_key", vault_key_id: made.id }), "the new setting of the host");
  check(true, "the host signs in with this key from now on");
  // The old way is gone, so only the key can open the next session.
  await stop(agent);
  const old = readFileSync(join(ssh, "old.pub"));
  writeFileSync(join(ssh, "old.pub"), "");
  // A tap that comes with the message itself was meant for something else.
  await sleep(450);
  await click("Try it");
  await until(() => host.signIns() === 2, "the sign-in with the key", 20000);
  await connected();
  await run("PATH=$HOME/bin:$PATH; echo $((6 * 7))-key");
  await printed("42-key");
  check(passkeys.used === 1, "a new session signs in with the key, without another question");

  // 4. The same from the terminal. The key is there already, so the file stays as it is.
  const before = readFileSync(authorized, "utf8");
  // In the one that signed in without a key. The other one has no need for it.
  await click("test server", ".tab:first-child");
  await connected();
  await click("Session menu");
  await click("Put a key on this host…");
  await see("Put a key on test server");
  await enter();
  await waitFor("[...document.querySelectorAll('.toast')].some((node) => node.innerText.includes('The key john@portal is on test server.'))", "the message that the key is there");
  await sleep(1500);
  check(readFileSync(authorized, "utf8") === before && host.signIns() === 2, "a key that is there is not added twice, and nobody signs in for it");

  // 5. A password, which only the passkey opens.
  await click("Vault");
  await click("Add password");
  await field("Name", "sudo here");
  await field("Password", PASSWORD);
  await click("Add password", "dialog button");
  await see("Added sudo here");
  const [entry] = await until(async () => (await profile()).vault.payload.passwords, "the password on another device");
  check(js(Object.keys(entry).sort()) === js(["created_at", "encryption", "id", "name", "updated_at"]) && entry.name === "sudo here", "another device sees its name and its dates");
  check((await elsewhere("DELETE", "/api/vault/passkeys")).status === 409, "the server keeps the secret of a vault that has a password");
  await shot("vault-3-page");
  await click("More for sudo here");
  await click("Show for a moment");
  await see(PASSWORD);
  await click("Hide the password");
  check(!await evaluate(`document.documentElement.outerHTML.includes(${js(PASSWORD.slice(0, 9))})`), "it is shown for a moment, and then it is nowhere in the page");

  // 6. A program asks for it. A tap answers, and so does a key.
  await click("test server", ".tab[aria-selected=false]:last-of-type");
  await connected();
  await run("ask-sudo one");
  await offered(`Type sudo here on test server`);
  await sleep(500);
  await shot("vault-4-offer");
  check(!(await output()).includes("granted-") && !(await output()).includes("denied-"), "nothing is typed by itself");
  await click("Type sudo here", ".fill-offer button");
  await printed("granted-one");
  await withdrawn();
  await run("ask-sudo two");
  await offered("Ctrl+Shift+Enter");
  await press("Enter", 13, CTRL_SHIFT);
  await printed("granted-two");
  await run("ask-sudo three");
  await offered("Type sudo here");
  await type("wrong");
  await withdrawn();
  await enter();
  await printed("denied-three");
  check(true, "a tap and a key type it once, and who types something else is left alone");
  await run("ask-sudo again");
  await offered("Type sudo here");
  await page("Page.reload");
  await offered("Type sudo here on test server");
  await sleep(500);
  await click("Type sudo here", ".fill-offer button");
  await printed("granted-again");
  check(true, "a question that waits is still a question after a reload");

  // Another browser did not see where this session went. There one tap is enough only once the machine says its name.
  await evaluate("sessionStorage.removeItem('portal.machines')");
  await page("Page.reload");
  await connected();
  await run("ask-sudo far");
  await offered("Choose a password to type Another machine than test server may be asking");
  await type("wrong");
  await enter();
  await printed("denied-far");
  await run(`printf '\\033]2;me@%s: ~\\007' "$(uname -n)"; ask-sudo near`);
  await offered("Type sudo here on test server");
  await sleep(500);
  await click("Type sudo here", ".fill-offer button");
  await printed("granted-near");
  check(true, "in a session that was running already, one tap is enough only when its machine says its name");

  // 7. A code and a decision get no offer.
  for (const [command, answer] of [["ask-code five", "123456"], ["ask-sure six", "yes"]]) {
    await run(command);
    await sleep(700);
    check(await offer() === undefined, `${command.split(" ")[0]} gets no offer`);
    await run(answer);
  }
  await printed("sure-six");

  // The list is open when the program gives up. At the next question nothing may open by itself: its first entry has the focus.
  await run("ask-trap lone");
  await offered("Type sudo here on test server");
  await press("Enter", 13, CTRL_SHIFT + 1);
  await waitFor("document.activeElement?.role === 'menuitem'", "the list of passwords");
  writeFileSync(join(home, "go"), "");
  await printed("gone-lone");
  await withdrawn();
  await waitFor("!document.querySelector('.menu') && document.activeElement?.classList.contains('xterm-helper-textarea')", "the end of the list, with the focus in the terminal");
  rmSync(join(home, "go"));
  await run("ask-sudo after");
  await offered("Type sudo here on test server");
  await sleep(700);
  check(await evaluate("!document.querySelector('.menu') && document.activeElement?.classList.contains('xterm-helper-textarea')"), "a list that was open does not come back at the next question");
  await press("Enter", 13, CTRL_SHIFT);
  await printed("granted-after");

  // 8. The vault has to ask for the passkey first, and meanwhile the program leaves. Now a shell would show the password.
  await page("Page.reload");
  await connected();
  await evaluate("new Promise((done) => { const open = indexedDB.open('portal-vault', 2); open.onsuccess = () => { const store = open.result.transaction('keys', 'readwrite').objectStore('keys').clear(); store.onsuccess = () => { open.result.close(); done(); }; }; })");
  await page("Page.reload");
  await connected();
  // The owner takes their time.
  await evaluate("{ const { credentials } = navigator, get = credentials.get.bind(credentials); credentials.get = async (options) => { await new Promise((go) => { window.touchPasskey = go; }); return get(options); }; }");
  await run("ask-trap seven");
  await offered("Type sudo here on test server");
  await sleep(500);
  await click("Type sudo here", ".fill-offer button");
  await waitFor("!!window.touchPasskey && !!document.querySelector('.fill-offer [aria-busy=true]')", "the question for the passkey");
  writeFileSync(join(home, "go"), "");
  await printed("gone-seven");
  await withdrawn();
  await evaluate("window.touchPasskey()");
  await see("The terminal no longer asks for a password, so nothing was typed.");
  await run("echo still-$((6 * 7))");
  await printed("still-42");
  check(passkeys.used === 2, "a password that comes too late is not typed into the shell");

  // 9. A question about another machine takes a choice.
  await run("ask-hop four");
  await offered("Choose a password to type Another machine than test server may be asking");
  // Held down for a while, the key opens the list. It must not choose from it too.
  const hold = (autoRepeat) => page("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: CTRL_SHIFT, text: "\r", autoRepeat });
  await hold(false);
  const list = () => evaluate("document.activeElement?.role === 'menuitem' && document.activeElement.innerText.trim() === 'sudo here'");
  for (let turn = 0; turn < 40 && !(await list()); turn++) await hold(true);
  for (let turn = 0; turn < 10; turn++) await hold(true);
  await page("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: CTRL_SHIFT });
  await sleep(600);
  check(await list() && !(await output()).includes("-four"), "a key that is held down opens the list and chooses nothing");
  await shot("vault-5-choice");
  await enter();
  await printed("granted-four");
  // From now on every question here can come from that machine, whatever its words are.
  await run("ask-sudo there");
  await offered("Choose a password to type Another machine");
  await page("Page.reload");
  await offered("Choose a password to type Another machine");
  check(true, "after that nothing in this terminal is one tap away, also not after a reload");

  // 10. The sign-in of ssh itself, on a host that names its password. This server can't check one, so it says no and asks again.
  await click("Hosts");
  await click("New host");
  await field("Address", `ssh nobody@127.0.0.1 -p ${sshPort}`);
  await field("Name", "by password");
  await choose("Sign in with", "Password");
  await choose("Password", "sudo here");
  await shot("vault-6-host-names-password");
  await click("Save and connect");
  await printed(`nobody@[127.0.0.1]:${sshPort}'s password: `);
  await offered("Type sudo here on by password");
  await sleep(500);
  await shot("vault-7-sign-in");
  await click("Type sudo here", ".fill-offer button");
  await printed("Permission denied, please try again.");
  await offered("Type sudo here on by password");
  check((await profile()).hosts.payload.hosts.find((item) => item.name === "by password").auth.vault_password_id === entry.id, "a host can name its password, and the sign-in of ssh is offered that one, each time it asks");

  // 11. A host that refuses says why in plain words, and keeps its setting.
  chmodSync(authorized, 0o400);
  await click("Vault");
  await click("Add key");
  await click("Make a new key");
  await field("Name", "second");
  await click("Make key", "dialog button");
  await see("second is in your vault");
  await click("Put on a host…");
  await type("test");
  await enter();
  await see("second is not on test server. The file .ssh/authorized_keys can't be changed there, because the account may not write there.");
  await shot("vault-8-refused");
  check(readFileSync(authorized, "utf8") === before && (await profile()).hosts.payload.hosts[0].auth.vault_key_id === made.id, "a key that could not be added changes nothing");

  // 12. The same key for a host that is not in the list yet. Its form comes in between, and then everything goes on.
  chmodSync(authorized, 0o600);
  writeFileSync(join(ssh, "old.pub"), old);
  await startAgent();
  await click("Vault");
  await click("More for second");
  await click("Put on a host…");
  await click("New host", "[role=option]");
  await field("Address", `ssh ${user}@127.0.0.2 -p ${sshPort}`);
  await field("Name", "brand new");
  await shot("vault-9-new-host");
  await click("Save and go on");
  await see("First connection to brand new", 20000);
  await click("Trust and connect");
  await see("The key second is on brand new.", 20000);
  const { hosts: known } = (await profile()).hosts.payload, { keys: all } = (await profile()).vault.payload;
  const second = all.find((item) => item.name === "second"), brandNew = known.find((item) => item.name === "brand new");
  check(readFileSync(authorized, "utf8") === `${before}${second.public_key} second\n` && brandNew.hostname === "127.0.0.2" && brandNew.auth.vault_key_id === second.id, "a key goes onto a host that is added on the way");

  // 13. And the other way around: a key that is made in the form of a host.
  await click("Hosts");
  await click("New host");
  await field("Address", "third.example");
  await choose("Key", "Add a key…");
  await click("Make a new key");
  await field("Name", "third");
  await click("Make key", "dialog button");
  await see("third is in your vault");
  await click("Continue", "dialog button");
  await waitFor("document.querySelectorAll('dialog[open]').length === 1 && [...document.querySelectorAll('dialog select')].some((node) => node.selectedOptions[0]?.text === 'third')", "the form with the new key");
  await shot("vault-10-key-in-form");
  // However the last dialog closes, this is the key that was asked for.
  await choose("Key", "Add a key…");
  await click("Make a new key");
  await field("Name", "fourth");
  await click("Make key", "dialog button");
  await see("fourth is in your vault");
  await press("Escape", 27);
  await waitFor("document.querySelectorAll('dialog[open]').length === 1 && [...document.querySelectorAll('dialog select')].some((node) => node.selectedOptions[0]?.text === 'fourth')", "the form with the last key");
  await click("Cancel", "dialog button");
  check(true, "the form of a host makes a key and goes on with it");

  // 14. What Portal wrote down. The answers were typed into terminals that record everything they show.
  const files = written(), secrets = [PASSWORD, "Tr0ub4dor", readFileSync(copy, "utf8").split("\n")[3]];
  check(files.length > 3 && files.some((file) => file.includes("granted-two")) && !files.some((file) => secrets.some((secret) => file.includes(secret))), "neither the password nor the private key is in any file of the server");
  const events = JSON.parse(execFileSync("sh", ["-c", `python3 -I -c 'import json, sqlite3, sys; print(json.dumps([json.loads(row[0]) for row in sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True).execute("SELECT detail FROM audit_events WHERE event = ?", ("key_install",))]))' "$1"`, "sh", join(state, "data/portal.db")]).toString());
  check(js(events.map((event) => event.installed)) === js([true, true, false, true]) && events[0].fingerprint === made.fingerprint && events[3].target_host === "127.0.0.2", "the audit log has every key that went to a host");
  const unexpected = problems.filter((text) => !/status of 401/.test(text));
  check(unexpected.length === 0, `no errors in the console${unexpected.length ? ": " + unexpected.join("\n") : ""}`);
  console.log("PASS: keys and passwords work from the vault to the host in Chromium");
} catch (error) {
  if (process.env.SHOTS && browser) writeFileSync(join(process.env.SHOTS, "failed.png"), Buffer.from((await browser.page("Page.captureScreenshot")).data, "base64"));
  if (browser?.problems.length) console.error("console:", browser.problems.join("\n"));
  throw error;
} finally {
  await Promise.all([browser?.close(), stop(portal), stop(sshd), stop(agent)]);
  rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
