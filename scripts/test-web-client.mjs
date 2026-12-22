// End-to-end check of the web client in a real Chromium browser against a real
// Hub and a real SSH server: passkey sign-in, a new host, vault access approved
// like Portal desktop does, signing in with a vault key, the host key question,
// typing, resuming after a reload and after a Hub restart, an edit made while the
// Hub is away, and signing out. A service on another port of the Hub's host tries
// to use the session cookie.
//
//   npm ci --prefix web && npm run build --prefix web && cargo build -p portal-hub
//   nix develop --command node scripts/test-web-client.mjs target/debug/portal-hub
//
// Needs sshd, dtach and script (the Nix shell has them) and Chromium; CHROME sets
// its path. SHOTS=folder saves screenshots. Runs only local processes and removes
// their temporary directories.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { wrapSecret } from "../web/dev/wrap-secret.mjs";
import { openChromium, sleep } from "./chromium.mjs";

const HUB = process.argv[2] || "target/debug/portal-hub";
const fixture = JSON.parse(readFileSync(new URL("../hub/contracts/portal-hub/v2/fixtures/vault-key-desktop.json", import.meta.url)));
const user = userInfo().username;
const freePort = () => new Promise((resolve) => { const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
const [port, sshPort] = [await freePort(), await freePort()];
const origin = `http://portal-hub.localhost:${port}`;
const local = `http://127.0.0.1:${port}`;
// Not tmpdir(): the Nix shell's is too long for the path of a Unix socket.
const state = mkdtempSync("/tmp/ph-");
const env = { ...process.env, PORTAL_HUB_RUN_DIR: join(state, "run"), PORTAL_HUB_PUBLIC_URL: origin };
delete env.SSH_ORIGINAL_COMMAND;
delete env.SSH_AUTH_SOCK;
let hub, sshd, browser, neighbour;
const check = (ok, message) => { if (!ok) throw new Error("FAILED: " + message); console.log("ok -", message); };
const js = JSON.stringify;

async function startHub() {
  hub = spawn(HUB, ["--state-dir", join(state, "data"), "web", "--bind", `127.0.0.1:${port}`, "--public-url", origin], { env, stdio: ["ignore", "ignore", "inherit"] });
  for (let i = 0; i < 100; i++) {
    try { return await (await fetch(`${local}/api/info`)).json(); } catch { await sleep(50); }
  }
  throw new Error("the Hub did not start");
}
const stop = async (child) => { if (child && child.exitCode === null) { const gone = new Promise((resolve) => child.once("exit", resolve)); child.kill("SIGTERM"); await Promise.race([gone, sleep(5000)]); } };

function startSsh() {
  const dir = join(state, "ssh");
  mkdirSync(dir);
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "host")]);
  writeFileSync(join(dir, "authorized_keys"), fixture.key.public_key + "\n");
  writeFileSync(join(dir, "config"), `Port ${sshPort}\nListenAddress 127.0.0.1\nHostKey ${join(dir, "host")}\nPidFile none\nAuthorizedKeysFile ${join(dir, "authorized_keys")}\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nStrictModes no\nAllowUsers ${user}\nLogLevel ERROR\n`);
  // sshd insists on an absolute path.
  sshd = spawn(execFileSync("sh", ["-c", "command -v sshd"]).toString().trim(), ["-D", "-e", "-f", join(dir, "config")], { stdio: ["ignore", "ignore", "inherit"] });
}

try {
  startSsh();
  const info = await startHub();
  check(info.capabilities.web_client, "this Hub contains the web client");

  browser = await openChromium("--window-size=1280,800");
  const { page, evaluate, waitFor, navigate, addAuthenticator, problems } = browser;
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
  /** The terminal is a canvas, so read what the Hub recorded, through the page's own session. */
  const output = () => evaluate(`(async () => { const headers = { "X-Portal-Key": localStorage.getItem("portal.key") }; const { sessions } = await (await fetch("/api/sessions?active=true", { headers })).json(); return sessions.length ? (await fetch("/api/sessions/" + sessions[0].session_id + "/output", { headers })).text() : ""; })()`);
  const printed = async (text, ms = 10000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if ((await output()).includes(text)) return true; throw new Error(`"${text}" was not printed: ${js((await output()).slice(-400))}`); };
  const connected = () => waitFor("document.activeElement?.classList.contains('xterm-helper-textarea') && !document.querySelector('.term:not([hidden]) :is(.term-cover, .term-pill, .term-ended)')", "a connected terminal with the focus", 20000);

  // 1. A new Hub sends visitors to setup. The desktop's setup link makes the passkey.
  check(new URL((await fetch(local, { redirect: "manual" })).headers.get("location"), origin).pathname === "/admin", "a Hub without an owner does not show the client");
  await addAuthenticator();
  const { token } = JSON.parse(execFileSync(HUB, ["--state-dir", join(state, "data"), "owner-setup", "--json", "--username", "e2e-owner"], { env }));
  const verifier = randomBytes(32).toString("base64url");
  // The desktop's loopback address. Nobody listens there: the code is read from the address bar.
  const redirect_uri = `http://127.0.0.1:${await freePort()}/callback`;
  const oauth = new URLSearchParams({ response_type: "code", client_id: "portal-desktop", redirect_uri, state: randomBytes(24).toString("base64url"), code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
  await navigate(`${origin}/setup?${oauth}#token=${token}`);
  await waitFor("!document.getElementById('setup-form').hidden", "the setup form");
  await evaluate("document.getElementById('setup-button').click()");
  let code;
  for (let i = 0; i < 100 && !code; i++) {
    const { currentIndex, entries } = await page("Page.getNavigationHistory");
    code = entries.slice(0, currentIndex + 1).map((entry) => URL.parse(entry.url)?.searchParams.get("code")).find(Boolean);
    await sleep(100);
  }
  const tokens = await (await fetch(`${local}/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri, client_id: "portal-desktop", code_verifier: verifier }) })).json();
  const desktop = async (method, path, body) => { const response = await fetch(local + path, { method, headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" }, body: body && js(body) }); if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`); return response.json(); };
  const profile = async () => (await desktop("GET", "/api/sync/v2")).services;
  check(tokens.access_token, "the desktop is signed in");
  await desktop("PUT", "/api/sync/v2", { services: { vault: { expected_revision: (await profile()).vault.revision, payload: { keys: [fixture.key], secrets: [] }, tombstones: [] } } });

  // 2. The client signs in with the same passkey and never sees a token.
  problems.length = 0;
  await navigate(origin);
  await click("Sign in with passkey");
  await see("New host", "the Hosts page");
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
  await navigate(`http://portal-hub.localhost:${neighbour.address().port}/`);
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
  await waitFor("(() => { const select = [...document.querySelectorAll('select')].find((node) => node.querySelector('option[value=vault]')); select.value = 'vault'; select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()", "the sign-in choice");
  await waitFor(`(() => { const select = [...document.querySelectorAll('select')].find((node) => node.querySelector('option[value="${fixture.key.id}"]')); if (!select) return; select.value = ${js(fixture.key.id)}; select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`, "the vault key in the list");
  await shot("2-new-host");
  await click("Save and connect");

  // 4. Its key is in the vault, which this browser may not open yet.
  await see("Use your vault in this browser");
  await click("Ask for access");
  await see("Waiting for your approval");
  await shot("3-waiting");
  const saved = (await profile()).hosts.payload.hosts;
  check(saved.length === 1 && saved[0].hostname === "127.0.0.1" && saved[0].port === sshPort && saved[0].username === user && saved[0].auth.vault_key_id === fixture.key.id, "the desktop receives the new host");
  const [request] = (await desktop("GET", "/api/vault/enrollments?status=pending")).enrollments;
  await desktop("POST", `/api/vault/enrollments/${request.id}/approve`, { encrypted_secret_base64: wrapSecret(request.public_key_der_base64, Buffer.from(fixture.vault_secret)) });

  // 5. The approval opens the vault and the connection goes on by itself.
  await see("First connection to test server", undefined, 20000);
  await shot("4-host-key");
  await click("Trust and connect");
  await connected();
  check(true, "the approved browser signs in with the vault key");
  await type("echo $((6 * 7))-first");
  await enter();
  check(await printed("42-first"), "typing reaches the shell");
  await type("stty size; printf '\\033[31mred\\033[0m \\342\\234\\223\\n'");
  await enter();
  await printed("✓");
  await shot("5-terminal");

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

  // 7. A Hub restart ends its sessions. The tab says so instead of starting a new shell.
  await click("test server", ".tab, [role=tab]");
  await connected();
  await click("Snippets");
  await see("New snippet");
  await stop(hub);
  // The Hub is away. An edit waits in the page and arrives when the Hub is back.
  await click("New snippet");
  await field("Name", "Made offline");
  await field("Command", "uptime");
  await click("Save");
  await sleep(1000);
  await startHub();
  const arrived = async () => (await profile()).snippets.payload.snippets.some((snippet) => snippet.name === "Made offline" && snippet.command === "uptime");
  for (let i = 0; i < 100 && !(await arrived()); i++) await sleep(100);
  check(await arrived(), "an edit made while the Hub is away is saved when it is back");
  await waitFor("!document.querySelector('dialog[open]')", "the closed editor");
  await click("test server", ".tab, [role=tab]");
  await waitFor("!!document.querySelector('.term:not([hidden]) .term-ended')", "the end of the session after a restart", 25000);
  check(!(await profile()).hosts.payload.hosts.some((host) => host.last_connected || host.detected_os), "connecting leaves the synced profile alone");
  check((await output()) === "", "no new shell is started behind the user's back");
  await shot("8-after-restart");
  await enter();
  await connected();
  for (let i = 0; i < 100 && !(await output()); i++) await sleep(100); // its prompt
  await type("exit");
  await enter();
  await waitFor("!!document.querySelector('.term:not([hidden]) .term-ended')", "the end of the shell");
  check(true, "a new session starts with Enter and ends with exit");

  // 8. Signing out.
  await click("Settings");
  await click("Sign out");
  await see("Sign in with passkey");
  check(await replay("/api/sync/v2", { "x-portal-key": key }) === 401 && await evaluate("localStorage.getItem('portal.key')") === null, "signing out ends the session on the Hub");
  await shot("9-signed-out");

  // Broken connections and 401s are part of this test; anything else is not.
  const unexpected = problems.filter((text) => !/WebSocket connection to|status of 401|ERR_CONNECTION_REFUSED|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_EMPTY_RESPONSE|ERR_CONNECTION_RESET/.test(text));
  check(unexpected.length === 0, `no errors in the console${unexpected.length ? ": " + unexpected.join("\n") : ""}`);
  console.log("PASS: the web client works from sign-in to sign-out in Chromium");
} catch (error) {
  if (process.env.SHOTS && browser) writeFileSync(join(process.env.SHOTS, "failed.png"), Buffer.from((await browser.page("Page.captureScreenshot")).data, "base64"));
  if (browser?.problems.length) console.error("console:", browser.problems.join("\n"));
  throw error;
} finally {
  neighbour?.close();
  neighbour?.closeAllConnections();
  await Promise.all([browser?.close(), stop(hub), stop(sshd)]);
  rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
