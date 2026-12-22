// A pretend Portal Hub for UI work: demo data, no SSH, no passkey, nothing stored.
//   npm run mock      then, in another terminal,  npm run dev
// Answers only on 127.0.0.1. The "shell" is a toy that runs no commands.
//   MOCK=empty       a new account without hosts
//   MOCK=many        long lists and long names; MOCK_HOSTS=500 for even more
//   MOCK=signed-out  starts at the sign-in screen. Any passkey for localhost will do, for example
//                    one of a virtual authenticator (DevTools, More tools, WebAuthn)
// Vault: ask for access in the app, then approve every request like Portal desktop would:
//   curl -X POST http://127.0.0.1:8787/mock/approve
// With ?secret=anything the approval does not fit the vault, like one from a stranger.
// Change the vault with /mock/vault: ?keys=0 empties it, ?keys=9 makes it hold nine keys, ?damaged adds a key
// that never opens and ?password=secret a remote desktop password that opens with that vault secret only.
import { createServer } from "node:http";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { WebSocketServer } from "ws";
import { wrapSecret } from "./wrap-secret.mjs";

const PORT = Number(process.env.MOCK_PORT ?? 8787);
const mode = process.env.MOCK ?? "";
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const group = (n, name) => ({ id: uuid(100 + n), name, collapsed: false, created_at: ago(90000) });
const host = (n, name, hostname, os, extra = {}) => ({
  id: uuid(n), name, hostname, port: 22, username: "john", protocol: "ssh", auth: { type: "public_key", key_path: null, vault_key_id: uuid(301) },
  agent_forwarding: false, port_forwards: [], tags: [], created_at: ago(90000), updated_at: ago(5000), ...(os ? { detected_os: os } : {}), ...extra,
});
const empty = mode === "empty";
const groups = [group(1, "Production"), group(2, "Homelab"), group(3, "Monitoring")];
const hosts = empty ? [] : [
  host(1, "web-1", "web-1.example.net", "debian", { group_id: uuid(101), tags: ["nginx"], last_connected: ago(12) }),
  host(2, "web-2", "web-2.example.net", "debian", { group_id: uuid(101), tags: ["nginx"], last_connected: ago(300) }),
  host(3, "postgres-primary", "db-1.example.net", "ubuntu", { group_id: uuid(101), username: "postgres", tags: ["database"], last_connected: ago(2000) }),
  host(4, "build", "10.0.0.12", "nixos", { group_id: uuid(102), port: 2222, last_connected: ago(60) }),
  host(5, "nas", "nas.home.arpa", "freebsd", { group_id: uuid(102), username: "admin", auth: { type: "password" } }),
  host(6, "Home Assistant", "ha.home.arpa", "alpine", { group_id: uuid(102), username: "root" }),
  host(7, "Living room Mac", "mac-mini.home.arpa", "macos", { group_id: uuid(102), protocol: "vnc", vnc_port: 5900 }),
  host(8, "ping-finland", "fi.ping.example.net", "fedora", { group_id: uuid(103) }),
  host(9, "ping-germany", "de.ping.example.net", "arch", { group_id: uuid(103), jump_host_id: uuid(1) }),
  host(10, "scratch vm", "192.168.1.77", undefined, { username: "", auth: { type: "agent" } }),
  host(11, "a-very-long-host-name-that-needs-truncation.internal", "a-very-long-host-name-that-needs-truncation.internal.example.net", "rocky"),
];
const snippet = (n, name, command, extra = {}) => ({ id: uuid(200 + n), name, command, tags: [], host_ids: [], created_at: ago(9000), updated_at: ago(900), ...extra });
// Encrypted by the desktop's code, so decrypting works here too.
const vaultFixture = JSON.parse(readFileSync(new URL("../../hub/contracts/portal-hub/v2/fixtures/vault-key-desktop.json", import.meta.url), "utf8"));
const encryption = vaultFixture.key.encryption;
/** Encrypt like the desktop, with any vault secret. */
async function seal(text, secret) {
  const [{ argon2id }, { xchacha20poly1305 }] = await Promise.all([import("hash-wasm"), import("@noble/ciphers/chacha.js")]);
  const salt = randomBytes(16), nonce = randomBytes(24), { kdf, cipher } = encryption;
  const sealed = xchacha20poly1305(await argon2id({ password: secret, salt, parallelism: kdf.parallelism, iterations: kdf.iterations, memorySize: kdf.memory_kib, hashLength: 32, outputType: "binary" }), nonce).encrypt(Buffer.from(text));
  return { kdf, cipher, salt_base64: salt.toString("base64"), nonce_base64: nonce.toString("base64"), ciphertext_base64: Buffer.from(sealed).toString("base64") };
}

// The other demo keys hold an old kind of key file. That names no key, so their made-up fingerprints pass.
const oldKey = await seal("-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\n", vaultFixture.vault_secret);
const key = (n, name, algorithm, fingerprint) => ({ id: uuid(300 + n), name, public_key: `${algorithm} AAAAC3NzaC1lZDI1NTE5AAAAIDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDe`, fingerprint, algorithm, created_at: ago(80000), updated_at: ago(8000), encryption: oldKey });

const service = (payload) => ({ revision: randomUUID(), payload, tombstones: [] });
const services = {
  hosts: service({ hosts, groups: empty ? [] : groups }),
  snippets: service({ snippets: empty ? [] : [
    snippet(1, "Disk usage", "df -h | sort -k5 -h", { description: "Fullest disks last", tags: ["disk"] }),
    snippet(2, "Restart nginx", "sudo systemctl restart nginx && systemctl status nginx --no-pager", { host_ids: [uuid(1), uuid(2)], tags: ["nginx"] }),
    snippet(3, "Follow the journal", "journalctl -f -n 200"),
    snippet(4, "Update packages", "sudo apt update\nsudo apt full-upgrade -y\nsudo apt autoremove -y", { host_ids: [uuid(1), uuid(2), uuid(3)] }),
  ] }),
  vault: service({ keys: empty ? [] : [
    { ...key(1, "john@laptop", vaultFixture.key.algorithm, vaultFixture.key.fingerprint), encryption, created_at: ago(70000) },
    key(2, "deploy key", "ssh-rsa", "SHA256:Jq8r0vXk5sLqQeWcVbNmAs9dGhMTz3o2Yw1Zy7n2m6c"),
  ] }),
  settings: service({ theme: "portal-default", terminal_font_size: 14, terminal_scroll_speed: 2, portal_hub: { default_vault_key_id: uuid(301) } }),
};

const PROMPT = "\x1b[1;32mjohn@demo\x1b[0m:\x1b[1;34m~\x1b[0m$ ";
const demo = [
  `${PROMPT}htop\r\n\x1b[2J\x1b[H  \x1b[36mCPU\x1b[0m[\x1b[32m||||||||\x1b[31m|||\x1b[0m                 28.4%]   Tasks: \x1b[36m94\x1b[0m, \x1b[36m212\x1b[0m thr\r\n  \x1b[36mMem\x1b[0m[\x1b[32m||||||||||||||\x1b[33m||||\x1b[0m       5.1G/15.6G]   Load average: \x1b[1m0.42\x1b[0m 0.38 0.35\r\n  \x1b[36mSwp\x1b[0m[                               0K/2.0G]   Uptime: 41 days\r\n\r\n\x1b[30;42m  PID USER      PRI  NI  VIRT   RES S CPU% MEM%  Command           \x1b[0m\r\n 1043 postgres   20   0 1204M  342M S  8.1  2.1  postgres: writer\r\n 2210 www-data   20   0  214M   41M S  3.4  0.3  nginx: worker\r\n 2211 www-data   20   0  214M   39M S  2.9  0.3  nginx: worker\r\n 3312 john       20   0  98.1M 12.4M R  0.7  0.1  htop\r\n`,
  `${PROMPT}git log --oneline -5\r\n\x1b[33m4480b97\x1b[0m Merge concise-replies\r\n\x1b[33ma1fa825\x1b[0m docs: agents answer in plain English\r\n\x1b[33m0b55319\x1b[0m Merge tests-at-release\r\n\x1b[33m5b8ed8e\x1b[0m ci: tests run at release\r\n\x1b[33m84384b2\x1b[0m Merge fast-test\r\n${PROMPT}cargo test\r\n\x1b[1;32m   Compiling\x1b[0m portal v0.6.19\r\n\x1b[1;32m    Finished\x1b[0m test profile in 12.41s\r\ntest result: \x1b[32mok\x1b[0m. 412 passed; 0 failed\r\n${PROMPT}`,
  `${PROMPT}journalctl -f\r\n${Array.from({ length: 14 }, (_, i) => `\x1b[2mDec 21 20:${10 + i}:07\x1b[0m web-2 nginx[2210]: 10.0.0.${i} "GET /health" \x1b[${i % 5 ? 32 : 33}m${i % 5 ? 200 : 304}\x1b[0m`).join("\r\n")}\r\n`,
];
const session = (n, target, minutes, output, extra = {}) => ({ schema_version: 2, session_id: uuid(400 + n), session_name: `portal-${uuid(400 + n)}`, target_host: target.hostname, target_port: target.port, target_user: target.username, created_at: ago(minutes), updated_at: ago(minutes / 3), ended_at: null, active: true, output, ...extra });
const sessions = empty ? [] : [
  session(1, hosts[2], 95, demo[0]), session(2, hosts[3], 260, demo[1], { display_name: "portal build" }), session(3, hosts[1], 1500, demo[2]),
  session(4, hosts[0], 3000, demo[1], { ended_at: ago(2500), active: false }), session(5, hosts[7], 9000, demo[2], { ended_at: ago(8800), active: false }),
];
// A real key, so an unlocked browser can approve these devices.
const deviceKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" }).toString("base64");
const enrollments = empty ? [] : [
  { id: uuid(501), device_name: "Pixel 9 Pro XL", public_key_algorithm: "RSA-OAEP-SHA256", public_key_der_base64: deviceKey, status: "approved", encrypted_secret_base64: "AAAA", created_at: ago(40000), updated_at: ago(39990), approved_at: ago(39990), revoked_at: null },
  { id: uuid(502), device_name: "Firefox on Linux", public_key_algorithm: "RSA-OAEP-SHA256", public_key_der_base64: deviceKey, status: "pending", encrypted_secret_base64: null, created_at: ago(3), updated_at: ago(3), approved_at: null, revoked_at: null },
];

if (mode === "many") {
  const os = ["debian", "ubuntu", "nixos", "fedora", "arch", "alpine", "freebsd", undefined];
  for (const [n, name] of ["Amsterdam", "Frankfurt", "New York"].entries()) groups.push({ ...group(10 + n, name), parent_id: uuid(101 + (n % 2)) });
  for (let n = 0; n < Number(process.env.MOCK_HOSTS ?? 110); n++) hosts.push(host(1000 + n, `node-${n + 1}.${["ams", "fra", "nyc"][n % 3]}`, `node-${n + 1}.example.net`, os[n % 8], { group_id: uuid(n % 2 ? 101 + (n % 3) : 110 + (n % 3)), tags: n % 4 ? [] : ["cluster"] }));
  for (let n = 0; n < 45; n++) services.snippets.payload.snippets.push(snippet(100 + n, n % 9 ? `Snippet ${n + 1}` : `Snippet ${n + 1} with a very long name that does not fit on one line of a card at all`, n % 5 ? `echo ${n} && uptime` : `for host in $(cat hosts.txt); do\n  ssh "$host" 'sudo systemctl restart very-long-service-name-${n}.service'\ndone\necho done\nexit 0`, { tags: n % 3 ? [] : ["maintenance", "cluster", "nightly", "a-rather-long-tag-name", "more"], host_ids: n % 4 ? [] : hosts.slice(20, 20 + n).map((item) => item.id), description: n % 7 ? undefined : "A description that is much longer than the card is wide, so it has to end somewhere in the middle" }));
  for (let n = 0; n < 9; n++) sessions.push(session(100 + n, hosts[(n * 7) % hosts.length], 40 * n + 5, demo[n % 3], n % 4 ? {} : { display_name: "deploy the new release to every machine in the cluster, then watch the logs" }));
  for (let n = 0; n < 40; n++) sessions.push(session(200 + n, hosts[(n * 5) % hosts.length], 400 * n + 900, demo[n % 3], { ended_at: ago(400 * n + 100), active: false }));
  for (let n = 0; n < 8; n++) services.vault.payload.keys.push(key(100 + n, n ? `key ${n}` : "a-very-long-key-name-from-an-old-laptop@workstation.internal.example.net", ["ssh-ed25519", "ecdsa-sha2-nistp256", "sk-ssh-ed25519@openssh.com"][n % 3], `SHA256:${String(n).repeat(43)}`));
}

const demoKeys = [...services.vault.payload.keys];

let signedIn = mode !== "signed-out";
/** Nobody signed in to the open demo, so it asks for a key only after a real sign-in. */
let sessionKey;
const allowed = (given) => signedIn && (!sessionKey || given === sessionKey);
const streams = new Set();
const waiting = new Map();
const enrollmentEvent = (enrollment) => `event: vault_enrollment\ndata: ${JSON.stringify({ type: "vault_enrollment", enrollment })}\n\n`;
const decide = (enrollment, change) => {
  Object.assign(enrollment, change, { updated_at: ago(0) });
  for (const [stream, id] of waiting) if (id === enrollment.id) stream.write(enrollmentEvent(enrollment));
};
setInterval(() => { for (const stream of [...streams, ...waiting.keys()]) stream.write(":\n\n"); }, 15_000);
const revisions = () => Object.fromEntries(Object.entries(services).map(([name, item]) => [name, item.revision]));
const syncEvent = () => `event: sync\ndata: ${JSON.stringify({ api_version: 2, generated_at: ago(0), services: revisions() })}\n\n`;

createServer(async (req, res) => {
  const url = new URL(req.url, "http://mock");
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString() || "{}") : {};
  const send = (status, json) => { res.writeHead(status, { "content-type": "application/json" }); res.end(json === undefined ? undefined : JSON.stringify(json)); };
  const route = `${req.method} ${url.pathname}`;
  const id = /^\/api\/(?:sessions|vault\/enrollments)\/([0-9a-f-]{36})/.exec(url.pathname)?.[1];

  if (route === "GET /api/info") return send(200, { api_version: 2, version: "0.6.19", public_url: "http://127.0.0.1:" + PORT, capabilities: { web_client: true }, ssh_port: 2222, ssh_username: "portal-hub" });
  if (route === "POST /api/web/session/start") return send(200, { flow_id: randomUUID(), public_key: { publicKey: { challenge: randomBytes(32).toString("base64url"), timeout: 60000, allowCredentials: [], userVerification: "preferred" } } });
  if (route === "POST /api/web/session/finish") {
    signedIn = true;
    sessionKey = randomBytes(32).toString("base64url");
    return send(200, { id: uuid(1), username: "john", key: sessionKey });
  }
  if (route === "POST /mock/approve") {
    const pending = enrollments.filter((item) => item.status === "pending");
    for (const item of pending) decide(item, { status: "approved", encrypted_secret_base64: wrapSecret(item.public_key_der_base64, Buffer.from(url.searchParams.get("secret") ?? vaultFixture.vault_secret)), approved_at: ago(0) });
    return send(200, { approved: pending.map((item) => item.device_name) });
  }
  if (route === "POST /mock/vault") {
    let { keys, secrets = [] } = services.vault.payload;
    const count = url.searchParams.get("keys"), secret = url.searchParams.get("password");
    if (count !== null) [keys, secrets] = [Array.from({ length: Number(count) }, (_, n) => demoKeys[n] ?? key(200 + n, `key ${n + 1}`, "ssh-ed25519", `SHA256:${String(n).padStart(43, "k")}`)), []];
    if (secret !== null) secrets.push({ id: randomUUID(), name: "Living room TV", kind: "vnc_password", created_at: ago(0), updated_at: ago(0), encryption: await seal("hunter2", secret) });
    if (url.searchParams.has("damaged")) keys.push({ ...key(400 + keys.length, "old backup key", "ssh-rsa"), encryption: undefined });
    services.vault = { ...services.vault, revision: randomUUID(), payload: { keys, secrets } };
    for (const stream of streams) stream.write(syncEvent());
    return send(200, { keys: keys.length, passwords: secrets.length });
  }
  if (!allowed(req.headers["x-portal-key"])) return send(401, { error: "sign in first" });
  if (route === "GET /api/web/session") return send(200, { id: uuid(1), username: "john" });
  if (route === "DELETE /api/web/session") {
    signedIn = false;
    for (const stream of [...streams, ...waiting.keys()]) stream.end();
    return send(204);
  }
  if (route === "GET /api/sync/v2") return send(200, { api_version: 2, services });
  if (route === "PUT /api/sync/v2") {
    for (const [name, put] of Object.entries(body.services)) if (put.expected_revision !== services[name].revision) return send(409, { error: `revision conflict for ${name}` });
    for (const [name, put] of Object.entries(body.services)) services[name] = { revision: randomUUID(), payload: put.payload, tombstones: put.tombstones };
    for (const stream of streams) stream.write(syncEvent());
    return send(200, { api_version: 2, services });
  }
  if (route === "GET /api/sync/v2/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(syncEvent());
    streams.add(res);
    return req.on("close", () => streams.delete(res));
  }
  if (route === "GET /api/sessions") return send(200, { api_version: 2, generated_at: ago(0), sessions: sessions.map(({ output, ...item }) => ({ ...item, last_output_at: item.updated_at })) });
  const found = id && sessions.find((item) => item.session_id === id);
  if (url.pathname.startsWith("/api/sessions/") && url.pathname !== "/api/sessions/terminal") {
    if (!found) return send(404, { error: "session not found" });
    if (req.method === "GET") { res.writeHead(200, { "content-type": "application/octet-stream", "x-portal-truncated": "0" }); return res.end(Buffer.from(found.output).subarray(-Number(url.searchParams.get("bytes") ?? 262144))); }
    if (req.method === "DELETE") { found.active = false; found.ended_at = ago(0); return send(200, { api_version: 2, session_id: id, deleted: true, process_signaled: true }); }
    if (req.method === "PATCH") { found.display_name = body.display_name ?? undefined; return send(200, { api_version: 2, session_id: id, display_name: body.display_name, updated_at: ago(0) }); }
  }
  if (route === "GET /api/vault/enrollments") { const status = url.searchParams.get("status") ?? "pending"; return send(200, { enrollments: enrollments.filter((item) => status === "all" || item.status === status) }); }
  if (route === "POST /api/vault/enrollments") {
    const item = { ...body, id: randomUUID(), status: "pending", encrypted_secret_base64: null, created_at: ago(0), updated_at: ago(0), approved_at: null, revoked_at: null };
    enrollments.unshift(item);
    return send(200, item);
  }
  const enrollment = id && enrollments.find((item) => item.id === id);
  if (enrollment) {
    if (url.pathname.endsWith("/events")) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(enrollmentEvent(enrollment));
      waiting.set(res, enrollment.id);
      return req.on("close", () => waiting.delete(res));
    }
    if (url.pathname.endsWith("/approve")) {
      if (enrollment.status !== "pending") return send(400, { error: `vault enrollment is already ${enrollment.status}` });
      decide(enrollment, { status: "approved", encrypted_secret_base64: body.encrypted_secret_base64, approved_at: ago(0) });
    }
    if (url.pathname.endsWith("/revoke")) decide(enrollment, { status: "revoked", encrypted_secret_base64: null, revoked_at: ago(0) });
    return send(200, enrollment);
  }
  send(404, { error: "not found" });
}).on("upgrade", (req, socket, head) => {
  const [, key] = (req.headers["sec-websocket-protocol"] ?? "").split(/, */);
  if (new URL(req.url, "http://mock").pathname !== "/api/sessions/terminal" || !allowed(key)) return socket.destroy();
  sockets.handleUpgrade(req, socket, head, (ws) => fakeShell(ws));
}).listen(PORT, "127.0.0.1", () => console.log(`Mock Hub on http://127.0.0.1:${PORT}`));

const sockets = new WebSocketServer({ noServer: true });

// Hosts that only exist to look at a state: connect to john@changed.test, john@unknown.test ...
const HOSTS = {
  "192.168.1.77": { question: {} }, // the "scratch vm"
  "changed.test": { question: { old_fingerprint: "SHA256:Jq8r0vXk5sLqQeWcVbNmAs9dGhMTz3o2Yw1Zy7n2m6c" } },
  "unknown.test": { error: "ssh-keyscan failed for unknown.test:22: getaddrinfo unknown.test: Name or service not known" },
  "closed.test": { error: "ssh-keyscan failed for closed.test:22: " },
  "blocked.test": { error: "target host 'blocked.test' is not allowed by PORTAL_HUB_ALLOWED_TARGETS" },
  "denied.test": { denied: true },
  "silent.test": { silent: true },
};
const TRY = "colors, flood, stream 20, links, wide, full, plain, title x, copy x, bell, drop, exit";

function fakeShell(ws) {
  let line = "", record, paste = true, full = false, size = { cols: 80, rows: 24 }, unacknowledged = 0, resume;
  const say = (message) => ws.send(JSON.stringify(message));
  const send = (bytes) => {
    if (record) record.output = (record.output + bytes.toString()).slice(-2_000_000);
    unacknowledged += bytes.length;
    ws.send(bytes);
  };
  const out = (text) => send(Buffer.from(text));
  const prompt = () => out(`${paste ? "\x1b[?2004h" : "\x1b[?2004l"}${PROMPT}`);
  const end = () => { record.active = false; record.ended_at = ago(0); say({ type: "closed" }); ws.close(); };
  // A full-screen program: draws a frame of the size it was told and follows the mouse.
  const draw = () => {
    const rows = Array.from({ length: size.rows - 2 }, (_, y) => `\x1b[${y + 2};1H\x1b[34m│\x1b[0m${y === 1 ? ` full-screen, ${size.cols}x${size.rows}. Press q to leave.` : ""}\x1b[${y + 2};${size.cols}H\x1b[34m│\x1b[0m`);
    out(`\x1b[2J\x1b[H\x1b[34m┌${"─".repeat(size.cols - 2)}┐${rows.join("")}\x1b[${size.rows};1H\x1b[34m└${"─".repeat(size.cols - 2)}┘\x1b[0m\x1b[3;3H`);
  };
  // As the real Hub: 64 KiB frames, and a pause while the browser is more than 512 KiB behind.
  const stream = async (megabytes) => {
    const text = Buffer.from(Array.from({ length: 700 }, (_, i) => `\x1b[3${i % 8}m${String(i).padStart(5)}\x1b[0m \x1b[1mCompiling\x1b[0m some-crate v0.${i}.1 (/home/john/src/some-crate/${"x".repeat(i % 40)})\r\n`).join("")).subarray(0, 65536);
    const started = Date.now();
    for (let sent = 0; sent < megabytes * 1024 * 1024 && ws.readyState === 1; sent += text.length) {
      if (unacknowledged > 512 * 1024) await new Promise((done) => { resume = done; });
      send(text);
      await new Promise(setImmediate);
    }
    out(`\x1b[0m\r\nstream: ${megabytes} MiB in ${Date.now() - started} ms\r\n`);
    prompt();
  };
  const run = (command) => {
    const [name, argument = ""] = command.split(/ (.*)/s);
    if (name === "exit") return end();
    if (name === "drop") return ws.terminate();
    if (name === "stream") return void stream(Number(argument) || 20);
    if (name === "full") { full = true; out("\x1b[?1049h\x1b[?1000h\x1b[?1006h"); return draw(); }
    if (name === "colors") for (let i = 0; i < 16; i++) out(`\x1b[48;5;${i}m  \x1b[0m${i === 7 ? "\r\n" : ""}`);
    else if (name === "flood") for (let i = 0; i < 3000; i++) out(`\x1b[3${i % 8}m${i}\x1b[0m ${"lorem ipsum dolor sit amet ".repeat(4)}\r\n`);
    else if (name === "links") out("https://example.com/path?q=1  src/main.rs:42  \x1b]8;;https://example.org/hidden\x1b\\click me\x1b]8;;\x1b\\  \x1b]8;;file:///etc/passwd\x1b\\not me\x1b]8;;\x1b\\\r\n");
    else if (name === "wide") out("日本語 한국어 | 👩‍👩‍👧‍👦 | 🇫🇮 | é ñ ł | ├──┤ █▓▒░ |  \ue0b0 \uf09b \uf121  | \x1b[3mitalic\x1b[0m \x1b[4munder\x1b[0m \x1b[9mstrike\x1b[0m\r\n");
    else if (name === "plain") paste = !paste;
    else if (name === "title") out(`\x1b]2;${argument}\x07`);
    else if (name === "copy") out(`\x1b]52;c;${Buffer.from(argument).toString("base64")}\x07`);
    else if (name === "bell") out("\x07");
    else if (name) out(`mock: ${command}: this shell runs nothing. Try: ${TRY}\r\n`);
    out("\r\n");
    prompt();
  };
  const begin = (start) => {
    size = { cols: start.cols, rows: start.rows };
    record = sessions.find((item) => item.session_id === start.session_id);
    const known = Boolean(record);
    if (!record) sessions.unshift(record = { ...session(0, { hostname: start.target_host, port: start.target_port, username: start.target_user }, 0, ""), session_id: start.session_id });
    Object.assign(record, { active: true, ended_at: null });
    full = record.output.lastIndexOf("\x1b[?1049h") > record.output.lastIndexOf("\x1b[?1049l");
    say({ type: "started", session_id: start.session_id });
    ws.send(Buffer.from("\x1b[H\x1b[J")); // dtach clears the screen when a client attaches
    if (HOSTS[start.target_host]?.denied) { out(`${start.target_user}@${start.target_host}: Permission denied (publickey,password).\r\n`); return end(); }
    if (!known) { out(`Welcome to the mock Hub (${start.cols}x${start.rows}).\r\n\r\n`); prompt(); }
    if (start.detect_os) setTimeout(() => say({ type: "os_detected", uname: "Linux", os_release: 'ID=ubuntu\nNAME="Ubuntu"' }), 300);
  };
  let pending;
  ws.on("message", (data, binary) => {
    if (binary) {
      if (full) {
        if (data.toString() === "q") { full = false; out("\x1b[?1006l\x1b[?1000l\x1b[?1049l"); prompt(); }
        else out(`\x1b[4;3H\x1b[KInput: ${JSON.stringify(data.toString())}`);
        return;
      }
      for (const char of data.toString().replace(/\x1b\[20[01]~/g, "").replace(/\x1b\[?[\d;]*[A-Za-z]/g, "")) {
        if (char === "\r") { out("\r\n"); const command = line.trim(); line = ""; run(command); if (ws.readyState !== 1) return; }
        else if (char === "\x7f") { if (line) { line = line.slice(0, -1); out("\b \b"); } }
        else if (char === "\x03") { line = ""; out("^C\r\n"); prompt(); }
        else if (char >= " ") { line += char; out(char); }
      }
      return;
    }
    const message = JSON.parse(data.toString());
    if (message.session_id) {
      const host = HOSTS[message.target_host] ?? {};
      if (host.silent) return;
      if (message.attach_only && !sessions.some((item) => item.session_id === message.session_id && item.active)) { say({ type: "error", message: "this session has ended" }); return ws.close(); }
      if (host.error) { say({ type: "error", message: host.error }); return ws.close(); }
      if (host.question) { pending = message; say({ type: "host_key_verification", host: message.target_host, port: message.target_port, fingerprint: "SHA256:9dGhMTz3o2Yw1Zy7n2m6cJq8r0vXk5sLqQeWcVbNmAs", key_type: "ssh-ed25519", ...host.question }); }
      else setTimeout(() => begin(message), 150);
    } else if (message.type === "host_key_response") {
      if (message.accepted) begin(pending);
      else { say({ type: "error", message: "host key rejected by user" }); ws.close(); }
    } else if (message.type === "ack") {
      unacknowledged -= message.bytes;
      if (unacknowledged <= 512 * 1024) resume?.();
    } else if (message.type === "ping") {
      say({ type: "pong" });
    } else if (message.type === "resize") {
      size = { cols: message.cols, rows: message.rows };
      if (full) draw();
    } else if (message.type === "upload_file") {
      const { request_id, filename } = message;
      setTimeout(() => say({ type: "upload_file_result", request_id, path: `/home/demo/.cache/portal/pastes/${filename}` }), 400);
    }
  });
}
