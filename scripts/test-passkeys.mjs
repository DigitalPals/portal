// End-to-end check of the passkey pages in a real Chromium browser with a virtual
// WebAuthn authenticator: owner setup link, sign-in and recovery.
// No npm packages: Node 22+'s WebSocket and the DevTools protocol.
//
//   cargo build -p portal
//   node scripts/test-passkeys.mjs target/debug/portal
//
// Set CHROME to the browser executable (default: chromium). Runs only local
// processes (Portal, browser) and removes their temporary directories.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openChromium, sleep } from "./chromium.mjs";

const PORTAL = process.argv[2] || "target/debug/portal";
const port = 18000 + Math.floor(Math.random() * 1000);
const origin = `http://portal.localhost:${port}`;
const local = `http://127.0.0.1:${port}`;
const state = mkdtempSync(join(tmpdir(), "portal-e2e-state-"));
const env = { ...process.env, PORTAL_RUN_DIR: join(state, "run"), PORTAL_REQUIRE_BOOTSTRAP: "true", PORTAL_PUBLIC_URL: origin };
delete env.SSH_ORIGINAL_COMMAND;
let portal, browser;
const check = (ok, message) => { if (!ok) throw new Error("FAILED: " + message); console.log("ok -", message); };
const cli = (...args) => JSON.parse(execFileSync(PORTAL, ["--state-dir", join(state, "data"), ...args], { env }).toString());
/** Who these headers sign in as. */
const me = async (headers) => { const response = await fetch(`${local}/api/me`, { headers }); return response.ok ? (await response.json()).username : response.status; };

try {
  portal = spawn(PORTAL, ["--state-dir", join(state, "data"), "web", "--bind", `127.0.0.1:${port}`, "--public-url", origin], { env, stdio: ["ignore", "inherit", "inherit"] });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${local}/api/info`)).ok) break; } catch {}
    await sleep(100);
  }

  browser = await openChromium();
  const { page, evaluate, navigate, waitFor, addAuthenticator, anotherDevice } = browser;
  const open = async ({ token }) => {
    // From another page: a new fragment alone would not load the page again.
    await navigate("about:blank");
    await navigate(`${origin}/setup#token=${token}`);
    await waitFor("!document.getElementById('setup-form').hidden", "the setup form");
  };
  const click = (id) => evaluate(`document.getElementById("${id}").click()`);
  const saved = () => waitFor("document.body.innerText.includes('Your passkey is ready.')", "the end of the setup");
  const refused = async () => { try { await anotherDevice(origin); return false; } catch { return true; } };

  // 1. A new server says what to do; sign-in is not offered yet.
  await navigate(origin);
  check((await evaluate("document.body.innerText")).includes("Create your passkey."), "a new server asks to finish setup");
  check(!(await evaluate("!!document.querySelector('input[type=password]')")), "no password field anywhere");
  check(await refused(), "nobody can sign in yet");

  // 2. The setup link creates the owner's passkey.
  let authenticator = await addAuthenticator();
  const setup = cli("owner-setup", "--json", "--username", "e2e-owner");
  check(setup.setup_url === `${origin}/setup#token=${setup.token}`, "the CLI prints the setup link for the HTTPS-capable address");
  await open(setup);
  check(!(await evaluate("location.href")).includes(setup.token), "the setup token is removed from the address bar and history");
  check(await evaluate("document.getElementById('setup-account').textContent") === "e2e-owner", "the setup page shows the account name");
  await click("setup-button");
  await saved();
  check(await evaluate("document.querySelector('.setup-panel a').getAttribute('href')") === "/", "and leads to Portal");
  check((await fetch(`${local}/webauthn/setup/info`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: setup.token }) })).status === 400, "the setup link cannot be used twice");
  check(cli("bootstrap-status", "--json").owner_ready === true, "the server reports the owner as ready");

  // 3. The passkey signs in.
  const first = await anotherDevice(origin);
  check(await me(first) === "e2e-owner", "the passkey signs in without typing anything");

  // 4. Recovery on the server: a reset link replaces the passkey on a new device.
  const reset = cli("owner-setup", "--json", "--mode", "reset");
  await page("WebAuthn.removeVirtualAuthenticator", { authenticatorId: authenticator });
  authenticator = await addAuthenticator(false);
  await open(reset);
  check((await evaluate("document.getElementById('setup-title').textContent")).includes("Replace"), "the reset page explains the replacement");
  await click("setup-button");
  // This one cannot open the vault. The page says so before the old passkey goes.
  await waitFor("!document.getElementById('setup-weak').hidden", "the warning about the vault");
  check(await me(first) === "e2e-owner" && cli("bootstrap-status", "--json").owner_ready === true, "a passkey that can't open the vault is not used without asking");
  await page("WebAuthn.removeVirtualAuthenticator", { authenticatorId: authenticator });
  authenticator = await addAuthenticator();
  await click("setup-again");
  await saved();
  check(await me(first) === 401, "a reset signs every browser out");
  check(await me(await anotherDevice(origin)) === "e2e-owner", "the new passkey signs in after a reset");

  // 5. Someone who does not use the vault can keep such a passkey.
  const again = cli("owner-setup", "--json", "--mode", "reset");
  await page("WebAuthn.removeVirtualAuthenticator", { authenticatorId: authenticator });
  await addAuthenticator(false);
  await open(again);
  await click("setup-button");
  await waitFor("!document.getElementById('setup-weak').hidden", "the warning about the vault");
  await click("setup-anyway");
  await saved();
  check(await me(await anotherDevice(origin)) === "e2e-owner", "it can be used without the vault");
  console.log("PASS: passkey setup, sign-in and recovery in Chromium");
} finally {
  await browser?.close();
  portal?.kill("SIGTERM");
  await sleep(500);
  rmSync(state, { recursive: true, force: true });
}
