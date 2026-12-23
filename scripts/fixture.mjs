// A Portal server, an SSH server and a browser that is signed in with a passkey, for the checks
// in this folder. Local processes only; `stop()` ends them and removes their files.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { openChromium, sleep } from "./chromium.mjs";

export const user = userInfo().username;
export const js = JSON.stringify;
/** Terminal output as lines of text, without colours, titles and modes. */
export const lines = (output) => output.replace(/\x1b\[[0-9;?>=<]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\r(?!\n)/g, "").split("\r\n");
export const freePort = () => new Promise((resolve) => { const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
export const check = (ok, message) => { if (!ok) throw new Error("FAILED: " + message); console.log("ok -", message); };
export const stop = async (child) => { if (child && child.exitCode === null) { const gone = new Promise((resolve) => child.once("exit", resolve)); child.kill("SIGTERM"); await Promise.race([gone, sleep(5000)]); } };

/** An SSH server that accepts the key in `dir`/key and nothing else. `dir` is the home folder of who signs in. */
async function startSsh(dir) {
  mkdirSync(dir);
  const port = await freePort();
  for (const name of ["host", "key"]) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", join(dir, name)]);
  writeFileSync(join(dir, "authorized_keys"), readFileSync(join(dir, "key.pub")));
  // A login gets a bash without anybody's settings: the same prompt and keys everywhere, and no
  // banner. Other commands and SFTP run as they are.
  const path = (program) => execFileSync("sh", ["-c", `command -v ${program}`]).toString().trim();
  // The bash of the Nix shell cannot edit a line or complete a word.
  const bash = ["/bin/bash", "/usr/bin/bash", path("bash")].find((file) => existsSync(file));
  const login = join(dir, "login"), sftp = [join(path("sshd"), "../../libexec/sftp-server"), "/usr/lib/openssh/sftp-server"].find((file) => existsSync(file));
  writeFileSync(login, `#!/bin/sh\nexport HOME=${dir} PATH='${process.env.PATH}'\ncd\n[ -n "$SSH_ORIGINAL_COMMAND" ] && exec sh -c "$SSH_ORIGINAL_COMMAND"\nexport PS1='$ '\nexec ${bash} --norc --noprofile -i\n`, { mode: 0o755 });
  writeFileSync(join(dir, "config"), `Port ${port}\nListenAddress 127.0.0.1\nHostKey ${join(dir, "host")}\nPidFile none\nAuthorizedKeysFile ${join(dir, "authorized_keys")}\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nStrictModes no\nAllowUsers ${user}\nLogLevel ERROR\nForceCommand ${login}\nSubsystem sftp ${sftp}\n`);
  // sshd insists on an absolute path.
  const child = spawn(path("sshd"), ["-D", "-e", "-f", join(dir, "config")], { stdio: ["ignore", "ignore", "inherit"] });
  return { port, dir, child, key: readFileSync(join(dir, "key"), "utf8") };
}

/** Everything a check needs. The owner is signed in and has one host, "test server", with a key in the vault. */
export async function openPortal(program, ...flags) {
  // Not tmpdir(): the Nix shell's is too long for the path of a Unix socket.
  const state = mkdtempSync("/tmp/ph-");
  const port = await freePort(), origin = `http://portal.localhost:${port}`, local = `http://127.0.0.1:${port}`;
  const env = { ...process.env, PORTAL_RUN_DIR: join(state, "run"), PORTAL_PUBLIC_URL: origin };
  delete env.SSH_ORIGINAL_COMMAND;
  delete env.SSH_AUTH_SOCK;
  let portal, ssh, browser;
  const close = async () => {
    await Promise.all([browser?.close(), stop(portal), stop(ssh?.child)]);
    rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  try {
    ssh = await startSsh(join(state, "ssh"));
    portal = spawn(program, ["--state-dir", join(state, "data"), "web", "--bind", `127.0.0.1:${port}`, "--public-url", origin], { env, stdio: ["ignore", "ignore", "inherit"] });
    for (let i = 0; ; i++) {
      try { await (await fetch(`${local}/api/info`)).json(); break; } catch { if (i > 100) throw new Error("the server did not start"); await sleep(50); }
    }
    browser = await openChromium("--window-size=1280,800", ...flags);
    const { page, evaluate, waitFor, navigate, addAuthenticator } = browser;
    const find = (selector, text) => `[...document.querySelectorAll(${js(selector)})].find((node) => node.checkVisibility() && !node.disabled && [node.innerText, node.ariaLabel, node.title].some((name) => name?.trim().startsWith(${js(text)})))`;
    const click = async (text, selector = "button, a") => {
      const { x, y } = await waitFor(`(() => { const node = ${find(selector, text)}; if (!node) return; node.scrollIntoView({ block: "nearest" }); const box = node.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`, `"${text}" to click`);
      for (const type of ["mousePressed", "mouseReleased"]) await page("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    };
    const see = (text, label = `"${text}"`, ms) => waitFor(`document.body.innerText.includes(${js(text)})`, label, ms);
    const type = (text) => page("Input.insertText", { text });
    /** `modifiers`: 1 Alt, 2 Ctrl, 8 Shift. */
    const press = async (key, code, windowsVirtualKeyCode, modifiers = 0, text) => { for (const kind of ["keyDown", "keyUp"]) await page("Input.dispatchKeyEvent", { type: kind, key, code, windowsVirtualKeyCode, modifiers, ...(text && kind === "keyDown" ? { text } : {}) }); };
    const enter = () => press("Enter", "Enter", 13, 0, "\r");
    const field = async (label, value) => {
      await waitFor(`(() => { const label = ${find("label", label)}; const input = label && document.getElementById(label.htmlFor); if (!input) return; input.focus(); input.select?.(); return true; })()`, `the field "${label}"`);
      await type(value);
    };
    /** A request of the signed-in page itself. */
    const ask = (path, options = {}) => evaluate(`fetch(${js(path)}, { ...${js(options)}, headers: { "content-type": "application/json", "X-Portal-Key": localStorage.getItem("portal.key") } }).then((response) => response.text())`);
    const sessions = async () => JSON.parse(await ask("/api/sessions?active=true")).sessions;
    /** Terminals are pictures, so read what the server recorded. */
    const output = (id) => ask(`/api/sessions/${id}/output`);
    const printed = async (id, text, ms = 10000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (lines(await output(id)).join("\n").includes(text)) return true; throw new Error(`"${text}" was not printed: ${js((await output(id)).slice(-600))}`); };
    /** The terminal in use has the focus, is connected and shows its first prompt. Its session ID. */
    const connected = async () => {
      const id = await waitFor("(() => { const pane = document.activeElement?.closest('.term'); return document.activeElement?.classList.contains('xterm-helper-textarea') && !pane.querySelector('.term-cover, .term-pill, .term-ended') && pane.id.slice(6); })()", "a connected terminal with the focus", 20000);
      await printed(id, "$ ");
      return id;
    };
    const shot = async (name) => { if (process.env.SHOTS) writeFileSync(join(process.env.SHOTS, `${name}.png`), Buffer.from((await page("Page.captureScreenshot")).data, "base64")); };

    const authenticator = await addAuthenticator();
    const { token } = JSON.parse(execFileSync(program, ["--state-dir", join(state, "data"), "owner-setup", "--json", "--username", "e2e-owner"], { env }));
    await navigate(`${origin}/setup#token=${token}`);
    await waitFor("!document.getElementById('setup-form').hidden", "the setup form");
    await evaluate("document.getElementById('setup-button').click()");
    await see("Your passkey is ready.");
    await navigate(origin);
    await click("Sign in with passkey");
    await see("New host", "the Hosts page");
    await click("Vault");
    await click("Add key");
    await field("Name", "test key");
    await field("Private key", ssh.key);
    await click("Add key", "dialog button");
    await see("test key");
    await click("Hosts");
    await click("New host");
    await field("Address", `ssh ${user}@127.0.0.1 -p ${ssh.port}`);
    await field("Name", "test server");
    await click("Save host");
    await see("test server");
    return { ...browser, state, env, origin, local, ssh, authenticator, find, click, see, type, press, enter, field, ask, sessions, output, printed, connected, shot, close };
  } catch (error) {
    if (process.env.SHOTS && browser) writeFileSync(join(process.env.SHOTS, "failed.png"), Buffer.from((await browser.page("Page.captureScreenshot")).data, "base64"));
    await close();
    throw error;
  }
}
