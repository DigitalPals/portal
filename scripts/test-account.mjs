// End-to-end check of passkeys, signed-in browsers and the lock, in a real Chromium against
// a real Portal server and a real SSH server: a second passkey from the settings, which gets
// the vault too; the first one goes, with everything that signed in with it; the second one
// signs in and opens a vault key; another browser is signed out and its terminal
// disconnects; the browser locks with a form half filled in, shows nothing, and goes
// on in the same terminal once the passkey opens it; an upload goes on behind the lock.
//
//   npm ci --prefix web && npm run build --prefix web && cargo build -p portal
//   nix develop --command node scripts/test-account.mjs target/debug/portal
//
// Needs sshd, dtach and script (the Nix shell has them), Node 22.13+ and Chromium; CHROME
// sets its path. SHOTS=folder saves screenshots. Nobody waits for the lock: the
// script writes to the database that nobody was here. Runs only local processes and removes
// their temporary directories.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openChromium, sleep } from "./chromium.mjs";

const PORTAL = process.argv[2] || "target/debug/portal";
const user = userInfo().username;
const freePort = () => new Promise((resolve) => { const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
const [port, sshPort] = [await freePort(), await freePort()];
const origin = `http://portal.localhost:${port}`;
const local = `http://127.0.0.1:${port}`;
// Not tmpdir(): the Nix shell's is too long for the path of a Unix socket.
const state = mkdtempSync("/tmp/pa-");
const env = { ...process.env, PORTAL_RUN_DIR: join(state, "run"), PORTAL_PUBLIC_URL: origin };
delete env.SSH_ORIGINAL_COMMAND;
delete env.SSH_AUTH_SOCK;
let portal, sshd, browser;
const check = (ok, message) => { if (!ok) throw new Error("FAILED: " + message); console.log("ok -", message); };
const js = JSON.stringify;
const stop = async (child) => { if (child && child.exitCode === null) { const gone = new Promise((resolve) => child.once("exit", resolve)); child.kill("SIGTERM"); await Promise.race([gone, sleep(5000)]); } };
const hash = (text) => createHash("sha256").update(text).digest("hex");
/** What the server keeps about a login, changed behind its back. */
const change = (sql, ...values) => { const db = new DatabaseSync(join(state, "data", "portal.db")); try { db.exec("PRAGMA busy_timeout = 5000"); return db.prepare(sql).run(...values).changes; } finally { db.close(); } };

try {
  const ssh = join(state, "ssh"), folder = join(state, "folder");
  mkdirSync(ssh);
  mkdirSync(folder);
  for (const name of ["host", "key"]) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", join(ssh, name)]);
  writeFileSync(join(ssh, "config"), `Port ${sshPort}\nListenAddress 127.0.0.1\nHostKey ${join(ssh, "host")}\nPidFile none\nAuthorizedKeysFile ${join(ssh, "key.pub")}\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nStrictModes no\nAllowUsers ${user}\nLogLevel ERROR\nSubsystem sftp internal-sftp -d ${folder}\n`);
  sshd = spawn(execFileSync("sh", ["-c", "command -v sshd"]).toString().trim(), ["-D", "-e", "-f", join(ssh, "config")], { stdio: ["ignore", "ignore", "inherit"] });
  portal = spawn(PORTAL, ["--state-dir", join(state, "data"), "web", "--bind", `127.0.0.1:${port}`, "--public-url", origin], { env, stdio: ["ignore", "ignore", "inherit"] });
  for (let i = 0; i < 100; i++) { try { await fetch(`${local}/api/info`); break; } catch { await sleep(50); } }

  browser = await openChromium("--window-size=1280,900");
  const { page, evaluate, waitFor, navigate, addAuthenticator, anotherDevice, passkeys, problems } = browser;
  const shot = async (name) => { if (process.env.SHOTS) writeFileSync(join(process.env.SHOTS, `${name}.png`), Buffer.from((await page("Page.captureScreenshot")).data, "base64")); };
  const find = (selector, text) => `[...document.querySelectorAll(${js(selector)})].find((node) => node.checkVisibility() && !node.disabled && [node.innerText, node.ariaLabel, node.title].some((name) => name?.trim().startsWith(${js(text)})))`;
  const click = async (text, selector = "button, a") => {
    const { x, y } = await waitFor(`(() => { const node = ${find(selector, text)}; if (!node) return; node.scrollIntoView({ block: "center" }); const box = node.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`, `"${text}" to click`);
    for (const type of ["mousePressed", "mouseReleased"]) await page("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  };
  const see = (text, label = `"${text}"`, ms) => waitFor(`document.body.innerText.includes(${js(text)})`, label, ms);
  const type = (text) => page("Input.insertText", { text });
  const press = async (key, code, modifiers = 0, text) => { for (const kind of ["keyDown", "keyUp"]) await page("Input.dispatchKeyEvent", { type: kind, key, code, modifiers, windowsVirtualKeyCode: { Enter: 13, Backspace: 8, Escape: 27 }[key] ?? key.toUpperCase().charCodeAt(0), text: kind === "keyDown" ? text : undefined }); };
  const enter = () => press("Enter", "Enter", 0, "\r");
  const field = async (label, value) => {
    await waitFor(`(() => { const label = ${find("label", label)}; const input = label && document.getElementById(label.htmlFor); if (!input) return; input.focus(); input.select?.(); return true; })()`, `the field "${label}"`);
    await type(value);
  };
  const choose = (value, label) => waitFor(`(() => { const select = [...document.querySelectorAll("select")].find((node) => [...node.options].some((option) => option.value === ${js(value)})); if (!select) return; select.value = ${js(value)}; select.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`, label);
  const connected = () => waitFor("document.activeElement?.classList.contains('xterm-helper-textarea') && !document.querySelector('.term:not([hidden]) :is(.term-cover, .term-pill, .term-ended)')", "a connected terminal with the focus", 20000);
  const as = (headers) => async (method, path) => (await fetch(local + path, { method, headers })).status;
  /** Requests of the page itself. */
  const ask = (path) => evaluate(`fetch(${js(path)}, { headers: { "X-Portal-Key": localStorage.getItem("portal.key") ?? "" } }).then(async (response) => ({ status: response.status, body: await response.text() }))`);
  const account = async () => JSON.parse((await ask("/api/account")).body);
  /** The terminal is a canvas, so read what the server recorded of the one in front. */
  const output = async () => { const id = await evaluate("location.pathname.split('/')[2]"); return (await ask(`/api/sessions/${id}/output`)).body; };
  const printed = async (text) => {
    for (let i = 0; i < 100; i++, await sleep(100)) if ((await output()).includes(text)) return true;
    throw new Error(`"${text}" was not printed: ${js((await output()).slice(-300))}`);
  };
  /** A shell that is still starting can lose what is typed. */
  const quiet = async () => { for (let last = "", now = ""; !now || now !== last;) { last = now; await sleep(400); now = await output(); } };
  /** The terminal of another browser that is signed in, on the session that is running. */
  const terminalOf = async (headers) => {
    const { sessions: [session] } = await (await fetch(`${local}/api/sessions?active=true`, { headers })).json();
    const { "x-portal-key": key, ...rest } = headers;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/terminal`, { protocols: ["portal", key], headers: rest });
    const closed = new Promise((resolve) => { socket.onclose = resolve; socket.onerror = resolve; });
    await new Promise((resolve, reject) => { socket.onopen = resolve; setTimeout(() => reject(new Error("the other browser got no terminal")), 5000).unref(); });
    const started = new Promise((resolve) => { socket.onmessage = ({ data }) => { if (typeof data === "string" && JSON.parse(data).type === "started") resolve(true); }; });
    socket.send(js({ session_id: session.session_id, target_host: session.target_host, target_port: session.target_port, target_user: session.target_user, cols: 80, rows: 24, attach_only: true }));
    await started;
    return { closed: (ms) => Promise.race([closed.then(() => true), sleep(ms).then(() => false)]) };
  };

  // 1. The first passkey, from the link of the installer. Another browser of the owner signs in with it too.
  const first = await addAuthenticator();
  const { token } = JSON.parse(execFileSync(PORTAL, ["--state-dir", join(state, "data"), "owner-setup", "--json", "--username", "e2e-owner"], { env }));
  await navigate(`${origin}/setup#token=${token}`);
  await waitFor("!document.getElementById('setup-form').hidden", "the setup form");
  await evaluate("document.getElementById('setup-button').click()");
  await see("Your passkey is ready.");
  const laptop = await anotherDevice(origin);
  problems.length = 0;
  await navigate(origin);
  await click("Sign in with passkey");
  await see("New host", "the Hosts page");

  // 2. A key in the vault and a terminal that uses it.
  await click("Vault");
  await click("Add key");
  await field("Name", "work");
  await field("Private key", readFileSync(join(ssh, "key"), "utf8"));
  await click("Add key", "dialog button");
  await see("Your passkey opens these keys");
  await click("Hosts");
  await click("New host");
  await field("Address", `ssh ${user}@127.0.0.1 -p ${sshPort}`);
  await field("Name", "test server");
  await click("Save and connect");
  await click("Trust and connect");
  await connected();
  await quiet();
  await type("KEEP=still-here; echo $((6 * 7))-first");
  await enter();
  await printed("42-first");
  const other = await terminalOf(laptop);

  // 3. A second passkey, in the settings. The place of the first one refuses, another one takes it.
  await click("Settings");
  await see("Only one passkey opens your vault.");
  check((await account()).passkeys.length === 1 && (await account()).browsers.length === 2, "the settings list one passkey and two browsers");
  await shot("1-one-passkey");
  passkeys.used = 0;
  await click("Add passkey");
  await click("Continue", "dialog button");
  await see("There is a passkey for Portal in this place already.");
  check(passkeys.used === 1, "a passkey that works is asked first");
  // The old one does not answer from here on: nobody touches it.
  await page("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: first, enabled: false });
  const second = (await page("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", ctap2Version: "ctap2_1", hasPrf: true, transport: "usb", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } })).authenticatorId;
  await click("Try again", "dialog button");
  await see("Your new passkey is ready", undefined, 15000);
  await see("It signs you in and opens your vault");
  await shot("2-second-passkey");
  await field("Name", "Spare");
  await click("Done", "dialog button");
  await see("Each of them opens your vault");
  const [old, spare] = (await account()).passkeys;
  check(spare.name === "Spare" && spare.opens_vault && old.opens_vault && old.this && !spare.this, "the new passkey has its name and opens the vault at once");
  const { passkeys: copies } = JSON.parse((await ask("/api/vault/passkeys")).body);
  check(copies.length === 2 && copies.every((item) => item.sealed_secret) && copies[0].sealed_secret !== copies[1].sealed_secret, "each has its own sealed copy of the vault's secret");

  // 4. The first one goes, and with it every browser that signed in with it: this one and the laptop.
  check(await as(laptop)("GET", "/api/me") === 200, "the laptop is still signed in");
  await click(`More for ${old.name}`);
  await click("Remove", ".menu-item");
  await see("this is one of them");
  await shot("3-remove");
  await click("Remove passkey", "dialog button");
  await see("Sign in with passkey", "the sign-in page after the passkey went", 15000);
  check(await as(laptop)("GET", "/api/me") === 401 && await other.closed(3000), "browsers that signed in with it are signed out, and their terminals disconnect");
  await page("WebAuthn.removeVirtualAuthenticator", { authenticatorId: first });

  // 5. The spare is a real one: it signs in and opens the vault, without the first.
  const phone = await anotherDevice(origin);
  await navigate(origin);
  passkeys.used = 0;
  await click("Sign in with passkey");
  await click("Vault");
  await see("Your passkey opens these keys");
  await click("Hosts");
  await click("test server", ".host-main");
  // The session of before is still running.
  await click("New session", ".menu-item");
  await connected();
  await quiet();
  await type("echo $((6 * 7))-spare");
  await enter();
  check(await printed("42-spare") && passkeys.used === 1, "the second passkey signs in and its vault key opens a server, in one step");
  await type("KEEP=still-here");
  await enter();

  // 6. The phone is lost.
  const lost = await terminalOf(phone);
  await click("Settings");
  await waitFor("document.querySelectorAll('[aria-label^=\"Sign out Chrome\"]').length === 1", "the other browser in the list");
  await click("Sign out Chrome");
  check(await lost.closed(3000), "signing another browser out disconnects its terminal");
  check(await as(phone)("GET", "/api/sessions") === 401, "and it gets nothing any more");
  await see("Signed out Chrome");
  await shot("4-browsers");

  // 7. Nobody is here for a while, with a form half filled in.
  await click("Hosts");
  await click("New host");
  await field("Name", "half a name");
  const key = await evaluate("localStorage.getItem('portal.key')");
  const away = () => change("UPDATE web_sessions SET lock_after_minutes = 15, active_at = 'long ago' WHERE key_hash = ?", hash(key));
  passkeys.used = 0;
  check(away() === 1, "nobody was here for a while");
  check((await ask("/api/sessions")).status === 423, "the server locks this browser");
  await see("Portal is locked", undefined, 15000);
  await shot("5-locked");
  const hidden = await evaluate(`({ text: document.documentElement.innerText, title: document.title, app: document.querySelectorAll(".app, .term, canvas").length, above: [...document.querySelectorAll("dialog, [popover]")].filter((node) => node.checkVisibility()).length })`);
  check(!/test server|half a name|work|127\.0\.0\.1/.test(hidden.text) && hidden.title === "Portal" && !hidden.app && !hidden.above, "the locked page shows nothing of what is behind it");
  const stored = () => evaluate(`new Promise((resolve) => { const open = indexedDB.open("portal-vault"); open.onsuccess = () => { const all = open.result.transaction("keys").objectStore("keys").count(); all.onsuccess = () => { open.result.close(); resolve(all.result); }; }; })`);
  check(await stored() === 0, "the key of the vault is gone from this browser");
  // Ctrl+Shift+K would open the list of hosts.
  await press("K", "KeyK", 2 | 8);
  await sleep(300);
  check(await evaluate("!document.querySelector('dialog[open]')"), "no shortcut opens anything over the lock");
  await page("Page.reload");
  await see("Portal is locked", "the lock after a reload");
  check((await ask("/api/sync/v2")).status === 423, "a reload changes nothing");
  await click("Unlock with passkey");
  await see("New host", "the Hosts page after the lock");
  check(passkeys.used === 1 && await stored() === 1, "one touch of the passkey opens Portal and the vault");

  // 8. Again, without a reload: the form is still there, and so is the terminal.
  await click("New host");
  await field("Name", "half a name");
  await field("Username", "somebody");
  away();
  await ask("/api/sessions");
  await see("Portal is locked", undefined, 15000);
  await click("Unlock with passkey");
  await waitFor("[...document.querySelectorAll('dialog[open] input')].some((input) => input.value === 'half a name')", "the form that was half filled in");
  check(await evaluate("document.activeElement?.value === 'somebody'"), "the form waits as it was, with the focus where it was");
  await shot("6-unlocked");
  await click("Cancel", "dialog button");
  await click("test server 2", ".tab, [role=tab]");
  await sleep(300); // it has the focus a moment before it is connected
  await connected();
  await quiet();
  await type("echo $KEEP-1");
  await enter();
  check(await printed("still-here-1"), "the terminal behind the lock is the same one");

  // Half a message in the text box waits too, and typing goes on in it.
  const written = () => evaluate("document.activeElement?.closest('.term-compose') && document.activeElement.value");
  await click("Session menu");
  await click("Write a message", "[role=menuitem]");
  await waitFor("document.activeElement?.closest('.term-compose') !== null", "the text box");
  await type("half a message");
  away();
  await ask("/api/sessions");
  await see("Portal is locked", undefined, 15000);
  await click("Unlock with passkey");
  await waitFor("document.querySelector('.term-compose textarea') && !document.querySelector('.term:not([hidden]) :is(.term-cover, .term-pill)')", "the text box and a connected terminal");
  await sleep(500);
  await type(", and the rest");
  check(await written() === "half a message, and the rest", "a message that is half written goes on after the lock");
  await evaluate("document.activeElement.select()");
  await press("Backspace", "Backspace");
  await press("Escape", "Escape");
  await connected();

  // An upload goes on behind the lock. How it went is for who opens Portal again.
  async function uploadBehindTheLock(name) {
    const file = join(state, name), arrived = join(folder, name);
    writeFileSync(file, Buffer.alloc(6_000_000, 7));
    await click("Files");
    await waitFor("document.querySelector('.files') && !document.querySelector('.files .loading, .files[aria-busy=true]')", "the files of the host");
    const { root } = await page("DOM.getDocument");
    const input = await page("DOM.querySelector", { nodeId: root.nodeId, selector: "dialog input[type=file]" });
    // The host stands still meanwhile, so that the lock comes first.
    const processes = () => readdirSync("/proc").flatMap((pid) => { try { const [, name, parent] = /\((.*)\) \S (\d+)/.exec(readFileSync(`/proc/${pid}/stat`, "utf8")); return [{ pid: Number(pid), name, parent: Number(parent) }]; } catch { return []; } });
    const below = (parent) => processes().filter((item) => item.parent === parent && item.name.startsWith("sshd")).flatMap(({ pid }) => [pid, ...below(pid)]);
    const connections = below(sshd.pid), all = (signal) => connections.forEach((pid) => process.kill(pid, signal));
    all("SIGSTOP");
    try {
      const helpers = () => processes().filter((item) => item.parent === portal.pid && item.name === "ssh").length, before = helpers();
      await page("DOM.setFileInputFiles", { files: [file], nodeId: input.nodeId });
      await see(`Uploading ${name}`);
      // A request that comes behind the lock would only wait. This one has begun.
      for (let i = 0; i < 100 && helpers() <= before; i++) await sleep(50);
      away();
      await ask("/api/sessions");
      await see("Portal is locked", undefined, 15000);
      check(connections.length > 0 && !existsSync(arrived), "the lock comes while a file is on its way");
    } finally {
      all("SIGCONT");
    }
    for (let i = 0; i < 100 && !existsSync(arrived); i++) await sleep(100);
    await sleep(300);
    check(readFileSync(arrived).equals(readFileSync(file)) && !await evaluate(`document.documentElement.outerHTML.includes(${js(name)})`), "the file arrives, and the locked page says nothing about it");
  }
  await uploadBehindTheLock("big.bin");
  await click("Unlock with passkey");
  await see("big.bin is on test server 2.");
  await waitFor("[...document.querySelectorAll('.toast')].some((node) => node.checkVisibility() && node.innerText.includes('big.bin'))", "the message in sight");
  check(true, "it says so once Portal is open again");

  await click("Vault");
  await see("Your passkey opens these keys");
  check(passkeys.used === 4, "and the vault is open again, without another question");

  // A password that is being typed in the form for a host does not wait behind the lock. The host does.
  await click("Hosts");
  await click("New host");
  await field("Name", "half a name");
  await choose("password", "signing in with a password");
  await choose("new", "a password for the vault");
  await waitFor("(() => { const node = document.querySelector('dialog input[type=password]'); node?.focus(); return !!node; })()", "the field for a password");
  await type("hunter2-secret");
  const holds = () => evaluate("[...document.querySelectorAll('input, textarea')].some((node) => node.value.includes('hunter2'))");
  check(await holds(), "a password is half typed");
  away();
  await ask("/api/sessions");
  await see("Portal is locked", undefined, 15000);
  check(!await holds(), "the lock lets go of it");
  await click("Unlock with passkey");
  await waitFor("[...document.querySelectorAll('dialog[open] input')].some((input) => input.value === 'half a name')", "the form for the host");
  check(!await holds() && await evaluate("document.querySelectorAll('dialog[open]').length === 1"), "and only the form for the host comes back");
  await click("Cancel", "dialog button");
  const used = passkeys.used;

  // 9. A weaker lock needs the passkey, a stronger one does not.
  await click("Settings");
  await waitFor("document.getElementById('lock-after')?.value === '15'", "the lock in the settings");
  change("UPDATE web_sessions SET confirmed_at = NULL");
  await choose("60", "a later lock");
  for (let i = 0; i < 50 && (await account()).lock.after_minutes !== 60; i++) await sleep(100);
  check((await account()).lock.after_minutes === 60 && passkeys.used === used + 1, "a later lock asks for the passkey");
  change("UPDATE web_sessions SET confirmed_at = NULL");
  await choose("15", "an earlier lock");
  for (let i = 0; i < 50 && (await account()).lock.after_minutes !== 15; i++) await sleep(100);
  check((await account()).lock.after_minutes === 15 && passkeys.used === used + 1, "an earlier one does not");
  await page("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: second, enabled: true });

  // 10. A locked browser can sign out without the passkey. What waited behind the lock is not for who does that.
  await click("test server 2", ".tab, [role=tab]");
  await connected();
  await uploadBehindTheLock("secret-name.bin");
  await click("Sign out");
  await see("Sign in to portal with your passkey.");
  await sleep(300);
  check(change("DELETE FROM web_sessions") === 0 && !await evaluate("document.documentElement.outerHTML.includes('secret-name')"), "a locked browser can sign out, and nothing of it is left on the page");

  // Broken connections, 401, 403 and 423 are part of this test; anything else is not.
  const unexpected = problems.filter((text) => !/WebSocket connection to|status of (401|403|423)|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_CONNECTION_RESET/.test(text));
  check(unexpected.length === 0, `no errors in the console${unexpected.length ? ": " + unexpected.join("\n") : ""}`);
  console.log("PASS: passkeys, browsers and the lock work in Chromium");
} catch (error) {
  if (process.env.SHOTS && browser) writeFileSync(join(process.env.SHOTS, "failed.png"), Buffer.from((await browser.page("Page.captureScreenshot")).data, "base64"));
  if (browser?.problems.length) console.error("console:", browser.problems.join("\n"));
  throw error;
} finally {
  await Promise.all([browser?.close(), stop(portal), stop(sshd)]);
  rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
