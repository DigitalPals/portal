// End-to-end check of alerts in a real Chromium browser against a real Portal server and a real
// SSH server: a program in one terminal needs its owner while another tab is in front. The tab, the
// title, the navigation, the Sessions page and a message say so until somebody looks. Then the
// service worker: what it shows for a push message, and where a click leads.
//
//   npm ci --prefix web && npm run build --prefix web && cargo build -p portal
//   nix develop --command node scripts/test-alerts.mjs target/debug/portal
//
// Needs sshd, ssh-agent, dtach and script (the Nix shell has them) and Chromium; CHROME sets its
// path. SHOTS=folder saves screenshots. Runs only local processes and removes their temporary
// directories. The browser finds no other computer, or it would get an address at Google's push
// service. So the push messages come from the DevTools protocol; that the server encrypts and
// sends them right is in the tests of server/src/web/alerts.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { openChromium, sleep } from "./chromium.mjs";

const PORTAL = process.argv[2] || "target/debug/portal";
const user = userInfo().username;
const freePort = () => new Promise((resolve) => { const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
const [port, sshPort] = process.env.PORTS ? process.env.PORTS.split(",").map(Number) : [await freePort(), await freePort()];
const origin = `http://portal.localhost:${port}`;
// Not tmpdir(): the Nix shell's is too long for the path of a Unix socket.
const state = mkdtempSync("/tmp/ph-");
const env = { ...process.env, PORTAL_RUN_DIR: join(state, "run"), PORTAL_PUBLIC_URL: origin, SSH_AUTH_SOCK: join(state, "agent") };
delete env.SSH_ORIGINAL_COMMAND;
let portal, sshd, agent, browser;
const js = JSON.stringify;
const check = (ok, message) => { if (!ok) throw new Error("FAILED: " + message); console.log("ok -", message); };
const stop = async (child) => { if (child && child.exitCode === null) { const gone = new Promise((resolve) => child.once("exit", resolve)); child.kill("SIGTERM"); await Promise.race([gone, sleep(5000)]); } };

async function startServers() {
  const dir = join(state, "ssh");
  mkdirSync(dir);
  for (const name of ["host", "client"]) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, name)]);
  writeFileSync(join(dir, "config"), `Port ${sshPort}\nListenAddress 127.0.0.1\nHostKey ${join(dir, "host")}\nPidFile none\nAuthorizedKeysFile ${join(dir, "client.pub")}\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nStrictModes no\nAllowUsers ${user}\nLogLevel ERROR\n`);
  sshd = spawn(execFileSync("sh", ["-c", "command -v sshd"]).toString().trim(), ["-D", "-e", "-f", join(dir, "config")], { stdio: ["ignore", "ignore", "inherit"] });
  agent = spawn("ssh-agent", ["-D", "-a", env.SSH_AUTH_SOCK], { stdio: "ignore" });
  await sleep(300);
  execFileSync("ssh-add", ["-q", join(dir, "client")], { env });
  portal = spawn(PORTAL, ["--state-dir", join(state, "data"), "web", "--bind", `127.0.0.1:${port}`, "--public-url", origin], { env, stdio: ["ignore", "ignore", "inherit"] });
  for (let i = 0; i < 100; i++) {
    try { return await (await fetch(`http://127.0.0.1:${port}/api/info`)).json(); } catch { await sleep(50); }
  }
  throw new Error("the server did not start");
}

try {
  check((await startServers()).capabilities.web_client, "this server contains the web client");
  const worker = await fetch(`http://127.0.0.1:${port}/sw.js`);
  check(worker.status === 200 && worker.headers.get("content-type").startsWith("text/javascript") && worker.headers.get("cache-control") === "no-cache", "the service worker comes from the root and is checked on every visit");

  browser = await openChromium("--window-size=1280,800", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE *.localhost");
  const { page, evaluate, waitFor, navigate, addAuthenticator, problems } = browser;
  const shot = async (name) => { if (process.env.SHOTS) writeFileSync(join(process.env.SHOTS, `alerts-${name}.png`), Buffer.from((await page("Page.captureScreenshot")).data, "base64")); };
  const find = (selector, text) => `[...document.querySelectorAll(${js(selector)})].find((node) => node.checkVisibility() && !node.disabled && [node.innerText, node.ariaLabel, node.title].some((name) => name?.trim().startsWith(${js(text)})))`;
  const click = async (text, selector = "button, a") => {
    const { x, y } = await waitFor(`(() => { const node = ${find(selector, text)}; if (!node) return; node.scrollIntoView({ block: "nearest" }); const box = node.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`, `"${text}" to click`);
    for (const type of ["mousePressed", "mouseReleased"]) await page("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  };
  const see = (text) => waitFor(`document.body.innerText.includes(${js(text)})`, `"${text}"`, 20000);
  const type = (text) => page("Input.insertText", { text });
  const enter = async () => { for (const kind of ["keyDown", "keyUp"]) await page("Input.dispatchKeyEvent", { type: kind, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: kind === "keyDown" ? "\r" : undefined }); };
  const connected = () => waitFor("document.activeElement?.classList.contains('xterm-helper-textarea') && !document.querySelector('.term:not([hidden]) :is(.term-cover, .term-pill, .term-ended)')", "a connected terminal with the focus", 20000);
  const tabs = () => evaluate("[...document.querySelectorAll('.tab')].map((tab) => ({ name: tab.ariaLabel, front: tab.ariaSelected === 'true', id: tab.dataset.tab }))");
  const api = (path) => evaluate(`fetch(${js(path)}, { headers: { "X-Portal-Key": localStorage.getItem("portal.key") } }).then((response) => response.text())`);
  const output = (id) => api(`/api/sessions/${id}/output`);
  const printed = async (id, text) => { for (const end = Date.now() + 10000; Date.now() < end; await sleep(100)) if ((await output(id)).includes(text)) return true; throw new Error(`"${text}" was not printed: ${js((await output(id)).slice(-400))}`); };
  /** One shell for every account, so that the lines below mean the same everywhere. */
  const shell = async () => {
    await connected();
    const { id } = (await tabs()).find((tab) => tab.front);
    await waitFor(`fetch("/api/sessions", { headers: { "X-Portal-Key": localStorage.getItem("portal.key") } }).then((response) => response.json()).then(({ sessions }) => sessions.some((session) => session.session_id === ${js(id)}))`, "the session on the server");
    // The account's own shell can greet at length. What is typed before its prompt gets lost.
    for (let last = "", quiet = 0; quiet < 6; await sleep(100)) { const now = await output(id); quiet = now && now === last ? quiet + 1 : 0; last = now; }
    await type("exec bash --norc --noprofile");
    await enter();
    await sleep(300);
    await type("echo SH$((40 + 2))");
    await enter();
    await printed(id, "SH42");
    return id;
  };
  const report = (pairs) => `printf '\\033]7501;${pairs}\\033\\\\'`;

  // 1. Two terminals on the same host.
  await addAuthenticator();
  const { token } = JSON.parse(execFileSync(PORTAL, ["--state-dir", join(state, "data"), "owner-setup", "--json", "--username", "e2e-owner"], { env }));
  await navigate(`${origin}/setup#token=${token}`);
  await waitFor("!document.getElementById('setup-form').hidden", "the setup form");
  await evaluate("document.getElementById('setup-button').click()");
  await see("Your passkey is ready.");
  problems.length = 0;
  await navigate(origin);
  await click("Sign in with passkey");
  await see("New host");
  await waitFor("(() => { const field = document.querySelector('[role=searchbox]'); field?.focus(); return field; })()", "the search field");
  await type(`${user}@127.0.0.1:${sshPort}`);
  await enter();
  await see("First connection to");
  await click("Trust and connect");
  const one = await shell();

  // 2. A program asks whether this terminal understands it.
  await type(`${report("?")}; IFS= read -rs -t 5 -d '\\' answer; printf '%q\\n' "$answer"`);
  await enter();
  check(await printed(one, "states=idle,working,done,blocked,error:kinds=permission,question,auth"), "a program hears that Portal understands the Program Status Protocol");

  await click("Session menu");
  await click("New session on this host", "[role=menuitem]");
  await waitFor("document.querySelectorAll('.tab').length === 2", "a second tab");
  const two = await shell();

  // 3. It needs its owner, who is looking at the other one by then.
  await type(`sleep 1.5; ${report("state=blocked:kind=permission:app=claude-code:msg=UnVuIGNhcmdvIHRlc3Q/")}`);
  await enter();
  await click("127.0.0.1", `.tab[data-tab="${one}"]`);
  await waitFor(`document.querySelector('.tab[data-tab="${two}"]').ariaLabel.endsWith(", needs you")`, "the tab that says so");
  check((await tabs()).every((tab) => tab.id === two ? !tab.front : tab.front), "the tab of a program that needs its owner says so while another is in front");
  await waitFor("document.title.startsWith('(1) ')", "the title");
  check(await evaluate("document.querySelector('.sidebar [href=\"/sessions\"]').ariaLabel") === "Sessions, 2 running, 1 waiting for you", "the title counts it and the navigation shows it");
  await see("Claude Code needs permission. Run cargo test?");
  check(await evaluate(`!!${find(".toast button", "Go to it")}`), "a message offers to go there");
  await see("Portal can alert this device when Claude Code needs you.");
  await shot("1-another-tab");
  await click("Sessions");
  await waitFor("[...document.querySelectorAll('.session-says')].some((node) => node.innerText.includes('Claude Code needs permission') && node.innerText.includes('Run cargo test?'))", "the card with the words of the program");
  check(await evaluate("document.querySelector('.session .session-says strong')?.innerText") === "Claude Code needs permission", "its card comes first and has its words");
  await shot("2-sessions");

  // 4. Looking is all it takes. The question itself is still open.
  // A tap that comes with a message was meant for something else.
  await sleep(450);
  await click("Go to it", ".toast button");
  await connected();
  await waitFor("!document.title.startsWith('(')", "the title without a number");
  await waitFor(`document.querySelector('.tab[data-tab="${two}"]').ariaLabel.endsWith(", waiting")`, "the open question");
  check(!(await evaluate("document.body.innerText")).includes("Run cargo test?"), "looking takes the number and the message away");
  await type(report("state=done:app=claude-code"));
  await enter();
  await waitFor(`!/, /.test(document.querySelector('.tab[data-tab="${two}"]').ariaLabel)`, "a tab without a sign");
  check(true, "what is finished under the eyes of the owner is no news");

  // 5. The service worker, with Portal in a tab in the background.
  await browser.send("Browser.grantPermissions", { origin, permissions: ["notifications"] });
  const registered = browser.once("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => registrations.find((item) => item.scopeURL === `${origin}/`)?.registrationId);
  await page("ServiceWorker.enable");
  await evaluate("navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(() => true)");
  const registrationId = await registered;
  await browser.send("Target.activateTarget", await browser.send("Target.createTarget", { url: "about:blank" }));
  await waitFor("document.visibilityState === 'hidden'", "Portal in the background");
  const push = (message) => page("ServiceWorker.deliverPushMessage", { origin, registrationId, data: js(message) });
  const shown = () => evaluate("navigator.serviceWorker.ready.then((one) => one.getNotifications()).then((all) => all.map(({ title, body, tag }) => ({ title, body, tag })))");
  await push({ session: two, title: "web-1", body: "Claude Code needs permission: Run cargo test?", waiting: [two] });
  for (let i = 0; i < 50 && !(await shown()).length; i++) await sleep(100);
  check(js(await shown()) === js([{ title: "web-1", body: "Claude Code needs permission: Run cargo test?", tag: two }]), "a push message becomes an alert");
  await push({ session: one, title: "web-1", body: "Claude Code is done", waiting: [one] });
  for (let i = 0; i < 50 && (await shown())[0]?.tag !== one; i++) await sleep(100);
  check((await shown()).map(({ tag }) => tag).join() === one, "a newer alert takes away what is over");
  const { targetInfos } = await browser.send("Target.getTargets");
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId: targetInfos.find((target) => target.type === "service_worker").targetId, flatten: true });
  // DevTools has no click on an alert, so the event is made by hand.
  await browser.send("Runtime.evaluate", { awaitPromise: true, expression: `(async () => {
    const [notification] = await registration.getNotifications();
    const event = new NotificationEvent("notificationclick", { notification });
    let work; event.waitUntil = (promise) => { work = promise; };
    dispatchEvent(event);
    await work;
  })()` }, sessionId);
  await waitFor(`location.pathname === ${js(`/t/${one}`)}`, "the terminal of the alert");
  check((await shown()).length === 0 && (await tabs()).length === 2, "a click goes to its terminal in the window that is open");

  // 6. The settings, in a browser that cannot reach its push service.
  await page("Page.bringToFront");
  await click("Settings");
  await click("Alerts on this device", "[role=switch]");
  await see("Your browser can't reach its push service.");
  await waitFor("!document.querySelector('[role=switch][aria-label=\"Alerts on this device\"]').checked", "the switch that goes back");
  check(JSON.parse(await api("/api/alerts")).devices.length === 0, "without a push service alerts stay off and the settings say why");
  await shot("3-settings");

  // Nobody was signed in at first.
  const unexpected = problems.filter((text) => !/status of 401/.test(text));
  check(unexpected.length === 0, `no errors in the console${unexpected.length ? ": " + unexpected.join("\n") : ""}`);
  console.log("PASS: alerts work from a program in a terminal to the screen of the owner");
} catch (error) {
  if (process.env.SHOTS && browser) writeFileSync(join(process.env.SHOTS, "alerts-failed.png"), Buffer.from((await browser.page("Page.captureScreenshot")).data, "base64"));
  if (browser?.problems.length) console.error("console:", browser.problems.join("\n"));
  throw error;
} finally {
  await Promise.all([browser?.close(), stop(portal), stop(sshd), stop(agent)]);
  rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
