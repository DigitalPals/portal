// A headless Chromium over the DevTools protocol, without npm packages, for the
// browser checks in this folder. Node 22+. CHROME sets the browser executable.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function openChromium(...flags) {
  const profile = mkdtempSync(join(tmpdir(), "portal-e2e-chrome-"));
  const chrome = spawn(process.env.CHROME || "chromium", ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", ...flags, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const close = async () => {
    const gone = new Promise((resolve) => chrome.once("exit", resolve));
    if (chrome.exitCode === null && chrome.kill("SIGTERM")) await Promise.race([gone, sleep(3000)]);
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  try {
    const address = await new Promise((resolve, reject) => {
      let buffer = "";
      chrome.stderr.on("data", (data) => { buffer += data; const match = buffer.match(/DevTools listening on (ws:\/\/\S+)/); if (match) resolve(match[1]); });
      chrome.once("error", reject);
      setTimeout(() => reject(new Error("chromium did not start")), 20000).unref();
    });
    const socket = new WebSocket(address);
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    let nextId = 1;
    const pending = new Map();
    /** Who waits for an event. */
    const waiting = new Map();
    /** The first answer of `pick` to such an event that is something. */
    const once = (method, pick) => new Promise((resolve) => waiting.set(method, (params) => { const found = pick(params); if (found) { waiting.delete(method); resolve(found); } }));
    /** What a user would find in the console: exceptions, errors, blocked by the CSP. */
    const problems = [];
    /** Counts how often a passkey was used. */
    const passkeys = { used: 0 };
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      const call = pending.get(message.id);
      pending.delete(message.id);
      if (call) message.error ? call.reject(new Error(JSON.stringify(message.error))) : call.resolve(message.result);
      else if (waiting.has(message.method)) waiting.get(message.method)(message.params);
      else if (message.method === "WebAuthn.credentialAsserted") passkeys.used++;
      else if (message.method === "Runtime.exceptionThrown") problems.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
      else if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") problems.push(message.params.args.map((arg) => arg.value ?? arg.description).join(" "));
      else if (message.method === "Log.entryAdded" && message.params.entry.level === "error") problems.push(`${message.params.entry.text} ${message.params.entry.url ?? ""}`);
    });
    const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const page = (method, params) => send(method, params, sessionId);
    for (const domain of ["Page", "Runtime", "Log"]) await page(`${domain}.enable`);
    await page("WebAuthn.enable", { enableUI: false });

    const evaluate = async (expression) => (await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
    const waitFor = async (expression, label, ms = 10000) => {
      for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(100)) {
        const value = await evaluate(expression);
        if (value) return value;
      }
      throw new Error(`timed out waiting for ${label}: ${await evaluate("document.body.innerText")}`);
    };
    const navigate = async (url) => {
      await page("Page.navigate", { url });
      await sleep(100);
      await waitFor("document.readyState === 'complete'", url);
    };
    /** `hasPrf: false` is a passkey that can sign in but not open the vault. */
    const addAuthenticator = async (hasPrf = true) => (await page("WebAuthn.addVirtualAuthenticator", { options: {
      protocol: "ctap2", ctap2Version: "ctap2_1", hasPrf, transport: "internal", hasResidentKey: true, hasUserVerification: true,
      isUserVerified: true, automaticPresenceSimulation: true } })).authenticatorId;
    /**
     * Signs in with the passkey on one of the server's own pages and takes the session out
     * of the browser: the headers of another device, which this browser knows nothing about.
     */
    const anotherDevice = async (origin) => {
      await navigate(`${origin}/setup`);
      const { key, error } = await evaluate(`(async () => {
        const post = async (path, body) => (await fetch("/api/web/session/" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
        const { flow_id, public_key, error } = await post("start", {});
        if (error) return { error };
        const credential = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(public_key.publicKey) });
        return post("finish", { flow_id, credential: credential.toJSON() });
      })().catch((error) => ({ error: String(error) }))`);
      if (!key) throw new Error(`the passkey does not sign in: ${error}`);
      const { cookies } = await page("Network.getCookies", { urls: [origin] });
      await page("Network.clearBrowserCookies");
      return { cookie: cookies.map(({ name, value }) => `${name}=${value}`).join("; "), "x-portal-key": key, origin };
    };
    return { send, once, page, evaluate, waitFor, navigate, addAuthenticator, anotherDevice, passkeys, problems, close };
  } catch (error) {
    await close();
    throw error;
  }
}
