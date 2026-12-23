// End-to-end check of the web client in a real Chromium browser against a real
// Portal server and a real SSH server: passkey sign-in, which also opens the vault, a new
// host, a key that the passkey does not open, signing in with a vault key, the host key
// question, typing, a file that goes to the host and comes back, resuming after a reload
// and after a server restart, with and without `portal keep`, an edit made while the server
// is away, signing out and back in. A service on another port of the server's host tries to
// use the session cookie.
//
//   npm ci --prefix web && npm run build --prefix web && cargo build -p portal
//   nix develop --command node scripts/test-web-client.mjs target/debug/portal
//
// Needs sshd, dtach and script (the Nix shell has them) and Chromium; CHROME sets
// its path. SHOTS=folder saves screenshots. Runs only local processes and removes
// their temporary directories.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { openChromium, sleep } from "./chromium.mjs";

const PORTAL = process.argv[2] || "target/debug/portal";
const fixture = JSON.parse(readFileSync(new URL("../server/contracts/v2/fixtures/vault-key.json", import.meta.url)));
const web = createRequire(new URL("../web/package.json", import.meta.url));
const [{ argon2id }, { xchacha20poly1305 }] = await Promise.all(["hash-wasm", "@noble/ciphers/chacha.js"].map((name) => import(web.resolve(name))));
/** What the client does in the browser, to look at its work from outside. */
async function open({ kdf, salt_base64, nonce_base64, ciphertext_base64 }, password) {
  const [salt, nonce, ciphertext] = [salt_base64, nonce_base64, ciphertext_base64].map((text) => new Uint8Array(Buffer.from(text, "base64")));
  const key = await argon2id({ password, salt, parallelism: kdf.parallelism, iterations: kdf.iterations, memorySize: kdf.memory_kib, hashLength: 32, outputType: "binary" });
  return Buffer.from(xchacha20poly1305(key, nonce).decrypt(ciphertext)).toString();
}
const keyFile = await open(fixture.key.encryption, fixture.vault_secret);
const user = userInfo().username;
const freePort = () => new Promise((resolve) => { const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
const [port, sshPort] = [await freePort(), await freePort()];
const origin = `http://portal.localhost:${port}`;
const local = `http://127.0.0.1:${port}`;
// Not tmpdir(): the Nix shell's is too long for the path of a Unix socket.
const state = mkdtempSync("/tmp/ph-");
const env = { ...process.env, PORTAL_RUN_DIR: join(state, "run"), PORTAL_PUBLIC_URL: origin };
delete env.SSH_ORIGINAL_COMMAND;
delete env.SSH_AUTH_SOCK;
let portal, keeper, sshd, browser, neighbour;
const check = (ok, message) => { if (!ok) throw new Error("FAILED: " + message); console.log("ok -", message); };
const js = JSON.stringify;

async function startServer() {
  portal = spawn(PORTAL, ["--state-dir", join(state, "data"), "web", "--bind", `127.0.0.1:${port}`, "--public-url", origin], { env, stdio: ["ignore", "ignore", "inherit"] });
  for (let i = 0; i < 100; i++) {
    try { return await (await fetch(`${local}/api/info`)).json(); } catch { await sleep(50); }
  }
  throw new Error("the server did not start");
}
const stop = async (child, signal = "SIGTERM") => { if (child && child.exitCode === null && child.signalCode === null) { const gone = new Promise((resolve) => child.once("exit", resolve)); child.kill(signal); await Promise.race([gone, sleep(5000)]); } };

function startSsh() {
  const dir = join(state, "ssh");
  mkdirSync(dir);
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "host")]);
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", join(dir, "second")]);
  writeFileSync(join(dir, "authorized_keys"), fixture.key.public_key + "\n");
  writeFileSync(join(dir, "config"), `Port ${sshPort}\nListenAddress 127.0.0.1\nHostKey ${join(dir, "host")}\nPidFile none\nAuthorizedKeysFile ${join(dir, "authorized_keys")}\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nStrictModes no\nAllowUsers ${user}\nLogLevel ERROR\nSubsystem sftp internal-sftp\n`);
  // sshd insists on an absolute path.
  sshd = spawn(execFileSync("sh", ["-c", "command -v sshd"]).toString().trim(), ["-D", "-e", "-f", join(dir, "config")], { stdio: ["ignore", "ignore", "inherit"] });
}

try {
  startSsh();
  const info = await startServer();
  check(info.capabilities.web_client, "this server contains the web client");

  browser = await openChromium("--window-size=1280,800");
  const { page, evaluate, waitFor, navigate, addAuthenticator, anotherDevice, passkeys, problems } = browser;
  const shot = async (name) => { if (process.env.SHOTS) writeFileSync(join(process.env.SHOTS, `${name}.png`), Buffer.from((await page("Page.captureScreenshot")).data, "base64")); };
  const find = (selector, text) => `[...document.querySelectorAll(${js(selector)})].find((node) => node.checkVisibility() && !node.disabled && [node.innerText, node.ariaLabel, node.title].some((name) => name?.trim().startsWith(${js(text)})))`;
  const click = async (text, selector = "button, a") => {
    // A real click, where the element is.
    const { x, y } = await waitFor(`(() => { const node = ${find(selector, text)}; if (!node) return; node.scrollIntoView({ block: "nearest" }); const box = node.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`, `"${text}" to click`);
    for (const type of ["mousePressed", "mouseReleased"]) await page("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  };
  const see = (text, label = `"${text}"`, ms) => waitFor(`document.body.innerText.includes(${js(text)})`, label, ms);
  const type = (text) => page("Input.insertText", { text });
  const enter = async () => { for (const kind of ["keyDown", "keyUp"]) await page("Input.dispatchKeyEvent", { type: kind, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: kind === "keyDown" ? "\r" : undefined }); };
  const field = async (label, value) => {
    await waitFor(`(() => { const label = ${find("label", label)}; const input = label && document.getElementById(label.htmlFor); if (!input) return; input.focus(); input.select?.(); return true; })()`, `the field "${label}"`);
    await type(value);
  };
  /** The terminal is a canvas, so read what the server recorded, through the page's own session. */
  const output = () => evaluate(`(async () => { const headers = { "X-Portal-Key": localStorage.getItem("portal.key") }; const { sessions } = await (await fetch("/api/sessions?active=true", { headers })).json(); return sessions.length ? (await fetch("/api/sessions/" + sessions[0].session_id + "/output", { headers })).text() : ""; })()`);
  const printed = async (text, ms = 10000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if ((await output()).includes(text)) return true; throw new Error(`"${text}" was not printed: ${js((await output()).slice(-400))}`); };
  /** A new shell shows something first. What is typed earlier can get lost. */
  const prompt = async () => { for (let i = 0; i < 100 && !(await output()); i++) await sleep(100); };
  const connected = () => waitFor("document.activeElement?.classList.contains('xterm-helper-textarea') && !document.querySelector('.term:not([hidden]) :is(.term-cover, .term-pill, .term-ended)')", "a connected terminal with the focus", 20000);

  // 1. A new server asks for setup. The link of the installer makes the passkey.
  check((await (await fetch(local)).text()).includes("Create your passkey."), "a server without an owner does not show the client");
  await addAuthenticator();
  const { token } = JSON.parse(execFileSync(PORTAL, ["--state-dir", join(state, "data"), "owner-setup", "--json", "--username", "e2e-owner"], { env }));
  await navigate(`${origin}/setup#token=${token}`);
  await waitFor("!document.getElementById('setup-form').hidden", "the setup form");
  await evaluate("document.getElementById('setup-button').click()");
  await see("Your passkey is ready.");
  // Another device of the owner, which watches what the browser saves.
  const device = await anotherDevice(origin);
  const elsewhere = async (method, path, body) => { const response = await fetch(local + path, { method, headers: { ...device, "content-type": "application/json" }, body: body && js(body) }); if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`); return response.json(); };
  const profile = async () => (await elsewhere("GET", "/api/sync/v2")).services;
  await elsewhere("PUT", "/api/sync/v2", { services: { vault: { expected_revision: (await profile()).vault.revision, payload: { keys: [fixture.key] }, tombstones: [] } } });

  // 2. The client signs in with the same passkey and never sees a token.
  problems.length = 0;
  passkeys.used = 0;
  await navigate(origin);
  await click("Sign in with passkey");
  await see("New host", "the Hosts page");
  check(passkeys.used === 1, "the passkey is asked once");
  check(await evaluate("document.cookie === '' && !Object.values(localStorage).join().includes('token')"), "page scripts can't see the session cookie");
  check((await fetch(`${local}/api/sessions/terminal`, { headers: { cookie: "portal_web=guess", origin: "http://evil.example" } })).status >= 400, "another site can't open a terminal");
  await shot("1-hosts-empty");
  const status = (key) => evaluate(`fetch("/api/sync/v2", { headers: ${js(key ? { "X-Portal-Key": key } : {})} }).then((response) => response.status)`);
  const key = await evaluate("localStorage.getItem('portal.key')");
  check(await status(key) === 200 && await status() === 401 && await status(key.replace(/^./, (first) => (first === "A" ? "B" : "A"))) === 401, "the cookie is worth nothing without the key in the page's storage");

  // Browsers send the cookie to every port of the host. What that service can do with it:
  let cookie = "";
  neighbour = createHttpServer(({ headers }, response) => { cookie ||= headers.cookie ?? ""; response.end("neighbour"); });
  await new Promise((resolve) => neighbour.listen(0, "127.0.0.1", resolve));
  await navigate(`http://portal.localhost:${neighbour.address().port}/`);
  const replay = (path, more = {}) => new Promise((resolve, reject) => {
    httpRequest(local + path, { headers: { cookie, origin, "sec-fetch-site": "same-origin", ...more } }, (response) => { response.resume(); resolve(response.statusCode); })
      .on("upgrade", (response, socket) => { socket.destroy(); resolve(response.statusCode); }).on("error", reject).end();
  });
  const socket = (protocols) => replay("/api/sessions/terminal", { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64"), "sec-websocket-protocol": protocols });
  const tries = [await replay("/api/sync/v2"), await replay("/api/sync/v2/events"), await replay("/api/sessions"), await socket("portal")];
  check(cookie.includes("portal_web=") && tries.every((code) => code === 401), "a neighbour on another port gets the cookie and gets nowhere with it");
  check(await replay("/api/sync/v2", { "x-portal-key": key }) === 200 && await socket(`portal, ${key}`) === 101, "with the key the same requests work");
  await navigate(origin);
  await see("New host", "the Hosts page after the neighbour");

  // 3. A new host, saved to the profile that every Portal shares.
  await click("New host");
  await field("Address", `ssh ${user}@127.0.0.1 -p ${sshPort}`);
  await field("Name", "test server");
  await waitFor("(() => { const select = [...document.querySelectorAll('select')].find((node) => node.querySelector('option[value=public_key]')); select.value = 'public_key'; select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()", "the sign-in choice");
  await waitFor(`(() => { const select = [...document.querySelectorAll('select')].find((node) => node.querySelector('option[value="${fixture.key.id}"]')); if (!select) return; select.value = ${js(fixture.key.id)}; select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`, "the vault key in the list");
  await shot("2-new-host");
  await click("Save and connect");

  // 4. The key was encrypted with another secret, like before a passkey reset. Its key file opens it, once.
  await see("Your passkey can't open this key");
  await shot("3-locked-key");
  const saved = (await profile()).hosts.payload.hosts;
  check(saved.length === 1 && saved[0].hostname === "127.0.0.1" && saved[0].port === sshPort && saved[0].username === user && saved[0].auth.vault_key_id === fixture.key.id, "another device receives the new host");
  await click("Choose key file");
  await field("Private key", keyFile);
  await click("Unlock key");

  // 5. The connection goes on by itself, with nobody else needed.
  await see("First connection to test server", undefined, 20000);
  await shot("4-host-key");
  await click("Trust and connect");
  await connected();
  check(passkeys.used === 1, "the browser signs in with the vault key, without another question");
  const [ours, ...others] = (await profile()).vault.payload.keys;
  check(!others.length && ours.id === fixture.key.id && ours.fingerprint === fixture.key.fingerprint && await open(ours.encryption, fixture.vault_secret).then(() => false, () => true), "the same key is encrypted with the browser's own secret now");
  const kept = await evaluate(`fetch("/api/vault/passkeys", { headers: { "X-Portal-Key": ${js(key)} } }).then((response) => response.json())`);
  check(kept.passkeys.length === 1 && kept.passkeys[0].sealed_secret && js(Object.keys(kept.passkeys[0]).sort()) === js(["credential_id", "sealed_secret"]), "the server has the vault's secret only as the passkey sealed it");
  await type("echo $((6 * 7))-first");
  await enter();
  check(await printed("42-first"), "typing reaches the shell");
  await type("stty size; printf '\\033[31mred\\033[0m \\342\\234\\223\\n'");
  await enter();
  await printed("✓");
  await shot("5-terminal");

  // 5b. A file goes to the folder of the shell and comes back. The title of the window tells which folder that is.
  const [here, there, back] = ["here", "on the host", "back"].map((name) => { mkdirSync(join(state, name)); return join(state, name); });
  const note = "it's a note.txt", contents = `Buy milk: ${randomBytes(8).toString("hex")}\n`;
  const arrives = async (path) => { for (let i = 0; i < 100 && !existsSync(path); i++) await sleep(100); return readFileSync(path, "utf8"); };
  writeFileSync(join(here, note), contents);
  // The account's own shell may have another idea of the title. Another name than its own would be another machine.
  await type(`cd '${there}'; exec sh -c "printf '\\033]2;me@${hostname()}: ${there}\\007'; exec sh"`);
  await enter();
  await waitFor(`document.querySelector('.tab[aria-selected=true]')?.innerText.startsWith(${js(`me@${hostname()}`)})`, "the title of the window");
  for (const kind of ["dragEnter", "dragOver", "drop"]) await page("Input.dispatchDragEvent", { type: kind, x: 640, y: 400, data: { items: [], files: [join(here, note)], dragOperationsMask: 1 } });
  await see("Upload here");
  await waitFor("document.querySelector('.files-path')?.innerText.includes('on the host')", "the folder of the shell");
  await shot("5b-dropped-file");
  check(!readdirSync(there).length, "a dropped file waits until its owner has seen the folder");
  await click("Upload here");
  check(await arrives(join(there, note)) === contents && readdirSync(there).length === 1, "then it is on the host, and nothing else is");
  await connected();
  await type("cat ");
  // A tap that comes with a message was meant for something else.
  await sleep(450);
  await click("Insert its path");
  await enter();
  check(await printed(contents.trim()), "its path is typed so that the shell reads it as one word");
  await page("Page.setDownloadBehavior", { behavior: "allow", downloadPath: back });
  await click("Files", ".terminal-actions button");
  await click(note, "[role=option]");
  check(await arrives(join(back, note)) === contents, "a click brings it back, with a link that holds no key");
  await shot("5c-files");
  await click("Close", "dialog button");
  await connected();
  await type("printf '\\033]2;\\007'");
  await enter();
  await waitFor("document.querySelector('.tab[aria-selected=true]')?.innerText.startsWith('test server')", "the name of the host on the tab again");

  // 6. A reload finds the same shell. So does a second look at the Sessions page.
  await type("KEEP=still-here");
  await enter();
  await page("Page.reload");
  await sleep(300);
  await connected();
  await type("echo $KEEP-1");
  await enter();
  check(await printed("still-here-1"), "the shell survives a reload");
  await waitFor("Object.values(JSON.parse(localStorage.getItem('portal.hosts') ?? '{}')).some((host) => host.os && host.connected)", "the system of the host");
  check(true, "the browser knows the system of the host and when it connected");
  await shot("6-after-reload");
  await click("Sessions");
  await see("Last output");
  await waitFor("[...document.querySelectorAll('canvas')].some((node) => node.checkVisibility() && node.width > 100)", "a picture of the session");
  await sleep(500);
  await shot("7-sessions");

  // 7. A restart of the server ends its sessions. The tab says so instead of starting a new shell.
  await click("test server", ".tab, [role=tab]");
  await connected();
  await click("Snippets");
  await see("New snippet");
  await stop(portal);
  // The server is away. An edit waits in the page and arrives when the server is back.
  await click("New snippet");
  await field("Name", "Made offline");
  await field("Command", "uptime");
  await click("Save");
  await sleep(1000);
  await startServer();
  const arrived = async () => (await profile()).snippets.payload.snippets.some((snippet) => snippet.name === "Made offline" && snippet.command === "uptime");
  for (let i = 0; i < 100 && !(await arrived()); i++) await sleep(100);
  check(await arrived(), "an edit made while the server is away is saved when it is back");
  await waitFor("!document.querySelector('dialog[open]')", "the closed editor");
  await click("test server", ".tab, [role=tab]");
  await waitFor("!!document.querySelector('.term:not([hidden]) .term-ended')", "the end of the session after a restart", 25000);
  check(!(await profile()).hosts.payload.hosts.some((host) => host.last_connected || host.os), "connecting leaves the synced profile alone");
  check((await output()) === "", "no new shell is started behind the user's back");
  await shot("8-after-restart");
  await enter();
  await connected();
  await prompt();
  await type("exit");
  await enter();
  await waitFor("!!document.querySelector('.term:not([hidden]) .term-ended')", "the end of the shell");
  check(true, "a new session starts with Enter and ends with exit");

  // With `portal keep` the sessions are not the server's any more. The shell goes on, in the open tab, without a reload.
  await stop(portal);
  env.PORTAL_KEEPER = "required";
  await startServer();
  await enter();
  await see("(portal keep) is not running on the server", "the reason why no terminal opens");
  await shot("8b-no-keeper");
  keeper = spawn(PORTAL, ["--state-dir", join(state, "data"), "keep"], { env, stdio: ["ignore", "ignore", "inherit"] });
  await click("Try again");
  await connected();
  await prompt();
  await type("KEPT=still-here; echo $((6 * 7))-kept");
  await enter();
  await printed("42-kept"); // what is typed just before a stop can get lost
  await evaluate("window.notReloaded = true");
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    const stopping = Date.now();
    await stop(portal, signal);
    const took = Date.now() - stopping;
    check(took < 2000, `an open browser does not hold up the end of the server (${signal}, ${took} ms)`);
    await waitFor("!!document.querySelector('.term:not([hidden]) :is(.term-cover, .term-pill)')", "the sign that the connection is gone");
    await startServer();
    await connected();
    await type(`echo $KEPT-${signal}`);
    await enter();
    check(await printed(`still-here-${signal}`) && await evaluate("window.notReloaded && document.querySelectorAll('.term').length === 1"), `the shell goes on in the open tab after a ${signal}`);
  }
  await shot("8c-kept");
  await type("exit");
  await enter();
  await waitFor("!!document.querySelector('.term:not([hidden]) .term-ended')", "the end of the kept shell");

  // 8. Signing out.
  await click("Settings");
  await see("This browser never locks"); // the lists above it are there, with buttons for other browsers
  await click("Sign out", ".setting button");
  await see("Sign in with passkey");
  check(await replay("/api/sync/v2", { "x-portal-key": key }) === 401 && await evaluate("localStorage.getItem('portal.key')") === null, "signing out ends the session on the server");
  await shot("9-signed-out");

  // 9. The passkey is all it takes to come back, keys included.
  await click("Sign in with passkey");
  await click("Vault");
  await see("Your passkey opens these keys");
  await sleep(1000); // the keys are tried one by one
  check(passkeys.used === 2 && await evaluate("!document.querySelector('.vault-status') && !document.querySelector('.vault-key .badge[data-tone=warn]')"), "signing in again opens the vault");
  check(await evaluate("document.querySelectorAll('.vault-key').length") === 1, "there is still one key");
  await shot("10-vault");
  await page("Page.reload");
  await see("Your passkey opens these keys");
  await click("Hosts");
  await click("test server", ".host-main");
  await connected();
  await prompt();
  await type("echo $((6 * 7))-again");
  await enter();
  check(await printed("42-again") && passkeys.used === 2, "a new session after a reload needs no passkey");
  await click("Vault");
  await click("Add key");
  await field("Name", "second key");
  await field("Private key", readFileSync(join(state, "ssh", "second"), "utf8"));
  await click("Add key", "dialog button");
  await see("second key");
  for (let i = 0; i < 50 && (await profile()).vault.payload.keys.length < 2; i++) await sleep(100);
  const [, second] = (await profile()).vault.payload.keys;
  check(second.name === "second key" && second.public_key === readFileSync(join(state, "ssh", "second.pub"), "utf8").trim().split(" ").slice(0, 2).join(" "), "a key added in the browser reaches the vault");

  // 10. A new vault: everything goes, on every device, and the passkey opens the new one.
  const copyOf = () => evaluate(`fetch("/api/vault/passkeys", { headers: { "X-Portal-Key": localStorage.getItem("portal.key") } }).then((response) => response.json()).then(({ passkeys }) => passkeys[0].sealed_secret)`);
  const old = await copyOf();
  await click("Remove this vault");
  await see("Start a new vault?");
  await shot("11-new-vault");
  await click("Remove and start new", "dialog button");
  await see("Your new vault is ready");
  check(await evaluate("document.body.innerText.includes('No keys yet')"), "the page shows an empty vault");
  check((await profile()).vault.payload.keys.length === 0 && await copyOf() !== old && passkeys.used === 2, "a new vault replaces the old one without another question");
  check((await profile()).hosts.payload.hosts.length === 1, "the hosts stay");
  await click("Add key");
  await field("Name", "fresh start");
  await field("Private key", keyFile);
  await click("Add key", "dialog button");
  await see("fresh start");
  check(true, "the new vault takes keys");

  // Broken connections and 401s are part of this test; anything else is not.
  const unexpected = problems.filter((text) => !/WebSocket connection to|status of 401|ERR_CONNECTION_REFUSED|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_EMPTY_RESPONSE|ERR_CONNECTION_RESET/.test(text));
  check(unexpected.length === 0, `no errors in the console${unexpected.length ? ": " + unexpected.join("\n") : ""}`);
  console.log("PASS: the web client works from sign-in to sign-out and back in Chromium");
} catch (error) {
  if (process.env.SHOTS && browser) writeFileSync(join(process.env.SHOTS, "failed.png"), Buffer.from((await browser.page("Page.captureScreenshot")).data, "base64"));
  if (browser?.problems.length) console.error("console:", browser.problems.join("\n"));
  throw error;
} finally {
  neighbour?.close();
  neighbour?.closeAllConnections();
  await Promise.all([browser?.close(), stop(portal), stop(keeper), stop(sshd)]);
  rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
