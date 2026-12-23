// A pretend Portal server for UI work: demo data, no SSH, no passkey, nothing stored.
//   npm run mock      then, in another terminal,  npm run dev
// Answers only on 127.0.0.1. The "shell" is a toy that runs no commands.
//   MOCK=empty       a new account without hosts
//   MOCK=many        long lists and long names; MOCK_HOSTS=500 for even more
//   MOCK=signed-out  starts at the sign-in screen. Any passkey for localhost will do, for example
//                    one of a virtual authenticator (DevTools, More tools, WebAuthn)
//   MOCK=locked      starts behind the lock. Also at any time: curl -X POST http://127.0.0.1:8787/mock/lock
// Vault: the first sign-in with a passkey opens it. The keys in it are locked, as after a passkey reset;
// vault-key.json in server/contracts/ belongs to "john@laptop". Change the vault with
//   curl -X POST "http://127.0.0.1:8787/mock/vault?keys=0"
// ?keys=0 empties it, ?keys=9 makes it hold nine keys, ?passwords=5 five passwords, and ?damaged adds a key that never opens.
// A terminal that asks for a password: connect to the NAS, or run sudo, passphrase, code or hop in any other.
// Files: every host has the same made-up disk. /root is closed, /srv/many holds 5,000 files, /srv/slow
// answers late, and uploads go at 10 MB/s, so that there is something to see.
// Programs: the shell knows "work", "ask", "finish", "fail", "say x" and "rest". They wait two seconds, to go to another tab.
// The same for any session:  curl -X POST "http://127.0.0.1:8787/mock/program?session=1&says=ask"
//   MOCK=no-output   a server that keeps no output, so there are no alerts
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.MOCK_PORT ?? 8787);
const mode = process.env.MOCK ?? "";
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const group = (n, name) => ({ id: uuid(100 + n), name, created_at: ago(90000) });
/** What each host says it runs, once somebody connects. */
const systems = new Map();
const host = (n, name, hostname, os, extra = {}) => {
  systems.set(hostname, os);
  return { id: uuid(n), name, hostname, port: 22, username: "john", auth: { type: "public_key", vault_key_id: uuid(301) }, tags: [], created_at: ago(90000), updated_at: ago(5000), ...extra };
};
const empty = mode === "empty";
const groups = [group(1, "Production"), group(2, "Homelab"), group(3, "Monitoring")];
const hosts = empty ? [] : [
  host(1, "web-1", "web-1.example.net", "debian", { group_id: uuid(101), tags: ["nginx"] }),
  host(2, "web-2", "web-2.example.net", "debian", { group_id: uuid(101), tags: ["nginx"] }),
  host(3, "postgres-primary", "db-1.example.net", "ubuntu", { group_id: uuid(101), username: "postgres", tags: ["database"] }),
  host(4, "build", "10.0.0.12", "nixos", { group_id: uuid(102), port: 2222 }),
  host(5, "nas", "nas.home.arpa", "freebsd", { group_id: uuid(102), username: "admin", auth: { type: "password" } }),
  host(6, "Home Assistant", "ha.home.arpa", "alpine", { group_id: uuid(102), username: "root" }),
  host(8, "ping-finland", "fi.ping.example.net", "fedora", { group_id: uuid(103) }),
  host(9, "ping-germany", "de.ping.example.net", "arch", { group_id: uuid(103) }),
  host(10, "scratch vm", "192.168.1.77", undefined, { username: "", auth: { type: "agent" } }),
  host(11, "a-very-long-host-name-that-needs-truncation.internal", "a-very-long-host-name-that-needs-truncation.internal.example.net", "rocky"),
];
const snippet = (n, name, command, extra = {}) => ({ id: uuid(200 + n), name, command, tags: [], host_ids: [], created_at: ago(9000), updated_at: ago(900), ...extra });
// A real key, so decrypting works here too.
const vaultFixture = JSON.parse(readFileSync(new URL("../../server/contracts/v2/fixtures/vault-key.json", import.meta.url), "utf8"));
const encryption = vaultFixture.key.encryption;
/** Encrypt, with any vault secret. */
async function seal(text, secret) {
  const [{ argon2id }, { xchacha20poly1305 }] = await Promise.all([import("hash-wasm"), import("@noble/ciphers/chacha.js")]);
  const salt = randomBytes(16), nonce = randomBytes(24), { kdf, cipher } = encryption;
  const sealed = xchacha20poly1305(await argon2id({ password: secret, salt, parallelism: kdf.parallelism, iterations: kdf.iterations, memorySize: kdf.memory_kib, hashLength: 32, outputType: "binary" }), nonce).encrypt(Buffer.from(text));
  return { kdf, cipher, salt_base64: salt.toString("base64"), nonce_base64: nonce.toString("base64"), ciphertext_base64: Buffer.from(sealed).toString("base64") };
}

// The other demo keys hold an old kind of key file. That names no key, so their made-up fingerprints pass.
const oldKey = await seal("-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\n", vaultFixture.vault_secret);
const key = (n, name, algorithm, fingerprint) => ({ id: uuid(300 + n), name, public_key: `${algorithm} AAAAC3NzaC1lZDI1NTE5AAAAIDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDe`, fingerprint, algorithm, created_at: ago(80000), updated_at: ago(8000), encryption: oldKey });

const password = async (n, name) => {
  const id = uuid(350 + n), text = JSON.stringify({ id, name, password: `demo password ${n}` });
  return { id, name, created_at: ago(60000), updated_at: ago(n === 1 ? 3000 : 60000), encryption: await seal(text.padEnd(256), vaultFixture.vault_secret) };
};
const demoPasswords = await Promise.all(["NAS admin", "sudo on the web servers"].map((name, n) => password(n + 1, name)));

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
  ], passwords: empty ? [] : demoPasswords }),
};

const PROMPT = "\x1b[1;32mjohn@demo\x1b[0m:\x1b[1;34m~\x1b[0m$ ";
const demo = [
  `${PROMPT}htop\r\n\x1b[2J\x1b[H  \x1b[36mCPU\x1b[0m[\x1b[32m||||||||\x1b[31m|||\x1b[0m                 28.4%]   Tasks: \x1b[36m94\x1b[0m, \x1b[36m212\x1b[0m thr\r\n  \x1b[36mMem\x1b[0m[\x1b[32m||||||||||||||\x1b[33m||||\x1b[0m       5.1G/15.6G]   Load average: \x1b[1m0.42\x1b[0m 0.38 0.35\r\n  \x1b[36mSwp\x1b[0m[                               0K/2.0G]   Uptime: 41 days\r\n\r\n\x1b[30;42m  PID USER      PRI  NI  VIRT   RES S CPU% MEM%  Command           \x1b[0m\r\n 1043 postgres   20   0 1204M  342M S  8.1  2.1  postgres: writer\r\n 2210 www-data   20   0  214M   41M S  3.4  0.3  nginx: worker\r\n 2211 www-data   20   0  214M   39M S  2.9  0.3  nginx: worker\r\n 3312 john       20   0  98.1M 12.4M R  0.7  0.1  htop\r\n`,
  `${PROMPT}git log --oneline -5\r\n\x1b[33m4480b97\x1b[0m Merge concise-replies\r\n\x1b[33ma1fa825\x1b[0m docs: agents answer in plain English\r\n\x1b[33m0b55319\x1b[0m Merge tests-at-release\r\n\x1b[33m5b8ed8e\x1b[0m ci: tests run at release\r\n\x1b[33m84384b2\x1b[0m Merge fast-test\r\n${PROMPT}cargo test\r\n\x1b[1;32m   Compiling\x1b[0m portal v0.6.19\r\n\x1b[1;32m    Finished\x1b[0m test profile in 12.41s\r\ntest result: \x1b[32mok\x1b[0m. 412 passed; 0 failed\r\n${PROMPT}`,
  `${PROMPT}journalctl -f\r\n${Array.from({ length: 14 }, (_, i) => `\x1b[2mDec 21 20:${10 + i}:07\x1b[0m web-2 nginx[2210]: 10.0.0.${i} "GET /health" \x1b[${i % 5 ? 32 : 33}m${i % 5 ? 200 : 304}\x1b[0m`).join("\r\n")}\r\n`,
];
const session = (n, target, minutes, output, extra = {}) => ({ schema_version: 2, session_id: uuid(400 + n), session_name: `portal-${uuid(400 + n)}`, target_host: target.hostname, target_port: target.port, target_user: target.username, created_at: ago(minutes), updated_at: ago(minutes / 3), ended_at: null, active: true, output, ...extra });
/** What programs say about themselves. */
const PROGRAMS = {
  work: () => ({ state: "working", app: "codex", message: "Reading the nginx configuration", progress: 40, since: ago(3) }),
  ask: () => ({ state: "blocked", kind: "permission", app: "claude-code", message: "Run cargo test?", since: ago(0), needs_you: true, window_title: "Fix the parser" }),
  finish: () => ({ state: "done", app: "claude-code", message: "All 412 tests pass. The parser accepts reports in pieces of any size now, and I added tests for that.", since: ago(0), needs_you: true }),
  fail: () => ({ state: "error", title: "cargo build", message: "Exit status 101, after 12 minutes.", since: ago(0), needs_you: true }),
  say: (text) => ({ title: "CI", message: text || "All green", since: ago(0), needs_you: true }),
  rest: () => ({ state: "idle", app: "claude-code", since: ago(0), window_title: "~/portal" }),
};
const sessions = empty ? [] : [
  session(1, hosts[2], 95, demo[0], { activity: { window_title: "htop" } }), session(2, hosts[3], 260, demo[1], { display_name: "portal build", activity: PROGRAMS.ask() }), session(3, hosts[1], 1500, demo[2], { activity: PROGRAMS.work() }),
  session(4, hosts[0], 3000, demo[1], { ended_at: ago(2500), active: false }), session(5, hosts[7], 9000, demo[2], { ended_at: ago(8800), active: false }),
];

if (mode === "many") {
  const os = ["debian", "ubuntu", "nixos", "fedora", "arch", "alpine", "freebsd", undefined];
  for (const [n, name] of ["Amsterdam", "Frankfurt", "New York"].entries()) groups.push({ ...group(10 + n, name), parent_id: uuid(101 + (n % 2)) });
  for (let n = 0; n < Number(process.env.MOCK_HOSTS ?? 110); n++) hosts.push(host(1000 + n, `node-${n + 1}.${["ams", "fra", "nyc"][n % 3]}`, `node-${n + 1}.example.net`, os[n % 8], { group_id: uuid(n % 2 ? 101 + (n % 3) : 110 + (n % 3)), tags: n % 4 ? [] : ["cluster"] }));
  for (let n = 0; n < 45; n++) services.snippets.payload.snippets.push(snippet(100 + n, n % 9 ? `Snippet ${n + 1}` : `Snippet ${n + 1} with a very long name that does not fit on one line of a card at all`, n % 5 ? `echo ${n} && uptime` : `for host in $(cat hosts.txt); do\n  ssh "$host" 'sudo systemctl restart very-long-service-name-${n}.service'\ndone\necho done\nexit 0`, { tags: n % 3 ? [] : ["maintenance", "cluster", "nightly", "a-rather-long-tag-name", "more"], host_ids: n % 4 ? [] : hosts.slice(20, 20 + n).map((item) => item.id), description: n % 7 ? undefined : "A description that is much longer than the card is wide, so it has to end somewhere in the middle" }));
  for (let n = 0; n < 9; n++) sessions.push(session(100 + n, hosts[(n * 7) % hosts.length], 40 * n + 5, demo[n % 3], { activity: Object.values(PROGRAMS)[n % 6](), ...(n % 4 ? {} : { display_name: "deploy the new release to every machine in the cluster, then watch the logs" }) }));
  for (let n = 0; n < 40; n++) sessions.push(session(200 + n, hosts[(n * 5) % hosts.length], 400 * n + 900, demo[n % 3], { ended_at: ago(400 * n + 100), active: false }));
  for (let n = 0; n < 8; n++) services.vault.payload.keys.push(key(100 + n, n ? `key ${n}` : "a-very-long-key-name-from-an-old-laptop@workstation.internal.example.net", ["ssh-ed25519", "ecdsa-sha2-nistp256", "sk-ssh-ed25519@openssh.com"][n % 3], `SHA256:${String(n).repeat(43)}`));
}

const demoKeys = [...services.vault.payload.keys];

/** Other devices with alerts, and this one once it asks. */
const alertDevices = empty ? [] : [{ id: uuid(501), name: "Chrome on Android", created_at: ago(20000), this: false, events: { attention: true, commands: true, bell: false } }];
function say(record, what, text) {
  record.activity = PROGRAMS[what](text);
  announce("sessions");
}
/** The owner looks at the session, as the real server hears it from the terminal. */
function seen(record) {
  if (!record?.activity?.needs_you) return;
  const { needs_you: _, ...activity } = record.activity;
  record.activity = ["done", "error"].includes(activity.state) || !activity.state ? { window_title: activity.window_title } : activity;
  announce("sessions");
}

let signedIn = mode !== "signed-out";
let isLocked = mode === "locked";
/** When a passkey was shown last, for what needs that. */
let confirmedAt = 0;
let lockAfter = 60;
const chosen = (item, own) => ({ last_used_at: ago(60 * 24 * 2), opens_vault: true, credential_id: `demo-${item.id}`, this: false, ...item, ...own });
const keyring = [
  chosen({ id: uuid(501), name: "Google Password Manager", created_at: ago(60 * 24 * 90) }, { last_used_at: ago(130), this: true }),
  ...(mode === "many" ? [
    chosen({ id: uuid(502), name: "YubiKey on the desk in the office, the one with the red sticker on it", created_at: ago(60 * 24 * 30) }, { opens_vault: false, last_used_at: null }),
    chosen({ id: uuid(503), name: "1Password", created_at: ago(60 * 24 * 12) }, { last_used_at: ago(60 * 24) }),
  ] : []),
];
const browsers = [
  { id: uuid(601), name: "Chrome on Linux", created_at: ago(60 * 24 * 12), last_seen_at: ago(0), locked: false, this: true },
  { id: uuid(602), name: "Chrome on Android, installed app", created_at: ago(60 * 24 * 40), last_seen_at: ago(125), locked: true, this: false },
  { id: uuid(603), name: "Safari on iPad", created_at: ago(60 * 24 * 3), last_seen_at: ago(14), locked: false, this: false },
];
const whose = () => ({ id: uuid(1), username: "john", ...(isLocked && { locked: true }), ...(lockAfter && { lock_after_minutes: lockAfter }) });
/** Nobody signed in to the open demo, so it asks for a key only after a real sign-in. */
let sessionKey;
const allowed = (given) => signedIn && (!sessionKey || given === sessionKey);
const streams = new Set();
/** The vault secret, sealed for each passkey. */
const passkeys = new Map();
setInterval(() => { for (const stream of streams) stream.write(":\n\n"); }, 15_000);
const revisions = () => Object.fromEntries(Object.entries(services).map(([name, item]) => [name, item.revision]));
const system = (hostname) => { const os = systems.get(hostname) ?? "ubuntu"; return os.endsWith("bsd") ? { uname: os } : { uname: "Linux", os_release: `ID=${os}` }; };
/** What the server learned about hosts. Most of them it knows from before. */
const facts = hosts.filter((item) => systems.get(item.hostname)).map((item, at) => ({
  target_user: item.username, target_host: item.hostname, target_port: item.port, ...system(item.hostname), connected_at: ago(60 * (at + 1) ** 2),
}));
const announce = (what) => { for (const stream of streams) stream.write(`event: ${what}\ndata: {}\n\n`); };
function learn({ target_user, target_host, target_port }, news) {
  let fact = facts.find((item) => item.target_user === target_user && item.target_host === target_host && item.target_port === target_port);
  if (!fact) facts.push(fact = { target_user, target_host, target_port });
  Object.assign(fact, news);
  announce("facts");
}

// The disk. Folders hold their entries by name, files their contents.
const HOME = "/home/john";
const file = (size, minutes, more) => ({ kind: "file", size, modified: ago(minutes), ...more });
const folder = (minutes, entries = {}, more) => ({ kind: "folder", modified: ago(minutes), entries: new Map(Object.entries(entries)), ...more });
const text = (content, minutes) => file(Buffer.byteLength(content), minutes, { data: Buffer.from(content) });
const disk = folder(90000, {
  etc: folder(5000, { hosts: text("127.0.0.1 localhost\n", 90000), nginx: folder(3000, { "nginx.conf": text("worker_processes auto;\n", 3000) }) }),
  home: folder(90000, { john: folder(12, {
    ".bashrc": file(3771, 90000), ".ssh": folder(80000), ".cache": folder(300),
    app: folder(40, { ".env": text("SECRET=1\n", 900), src: folder(60, { "main.rs": text("fn main() {}\n", 60) }), "README.md": file(4821, 1500), "Cargo.toml": file(612, 1500) }),
    Documents: folder(20000), Downloads: folder(400), empty: folder(100), dotfiles: folder(9000, { ".vimrc": file(120, 9000) }),
    current: { kind: "link", folder: true, modified: ago(40), to: "/srv/www" }, "old-link": { kind: "link" },
    "notes.md": text("# Notes\n\nBuy milk.\n", 12), "backup-2026-12-21.tar.gz": file(1_834_221_004, 1300), "Invoice 2026 (final).pdf": file(218_430, 60000), "größe ü.txt": text("umlauts\n", 7000),
    "a-very-long-name-for-a-file-that-somebody-exported-from-a-tool-with-too-many-options-2026-12-22T10-15-00.json": file(48_112_900, 700),
    "report10.csv": file(9200, 50), "report9.csv": file(8800, 80), "agent.sock": { kind: "other", modified: ago(700) },
  }) }),
  root: folder(90000, {}, { closed: true }),
  srv: folder(9000, { www: folder(4000, { "index.html": text("<h1>Hello</h1>\n", 4000) }), slow: folder(10, {}, { late: 2500 }), many: folder(30, Object.fromEntries(Array.from({ length: 5000 }, (_, n) => [`frame-${n + 1}.png`, file(20_000 + (n * 7919) % 900_000, n)]))) }),
  var: folder(9000, { log: folder(1, { syslog: file(2_140_332, 1), "auth.log": file(88_120, 4) }) }),
});
const FAILURES = { session: [404, "This session has ended, so its files are out of reach."], "no-sftp": [502, "This host has no SFTP server, and Portal needs one for files."], missing: [404, "There is no such file or folder on the host."], denied: [403, "You have no permission for this on the host."], exists: [409, "Something with this name is there already."], "not-a-file": [409, "This is not a file that can be downloaded or replaced."], link: [409, "This name is a link on the host, and Portal does not replace links. Upload to the folder that it leads to, or use another name."], "sign-in": [409, "Nobody has signed in to the host in this terminal yet."], folder: [409, "Portal does not know in which folder the shell is."], ticket: [404, "This download link works once and only for a minute. Click the file again."] };
const tickets = new Map();

/** The whole path, and what is there. */
function find(path, shell) {
  if (!path) path = shell ?? "~";
  if (!/^[/~]/.test(path)) { if (!shell) throw "folder"; path = `${shell}/${path}`; }
  const names = [];
  for (const name of path.replace(/^~(?=\/|$)/, HOME).split("/")) if (name === "..") names.pop(); else if (name && name !== ".") names.push(name);
  let at = disk;
  for (const name of names) {
    at = at?.entries?.get(name);
    if (at?.closed) throw "denied";
    if (at?.to) at = find(at.to).item;
  }
  return { path: "/" + names.join("/"), name: names.at(-1), folder: names.length ? "/" + names.slice(0, -1).join("/") : undefined, item: at };
}
const shown = ([name, { entries, data, to, closed, late, ...item }]) => ({ name, ...item });
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

async function files(req, url, session, body, send) {
  const [, , , , , action] = url.pathname.split("/");
  const at = (path, shell) => find(path, shell);
  if (!session?.active) throw "session";
  if (session.target_host === "nofiles.test") throw "no-sftp";
  if (session.target_host === "unsigned.test") throw "sign-in";
  if (req.method === "GET") {
    const { path, folder: parent, name, item } = at(url.searchParams.get("path") ?? "", url.searchParams.get("shell") ?? undefined);
    if (!item) throw "missing";
    if (item.late) await wait(item.late);
    if (item.kind === "folder") return send(200, { path, parent, home: HOME, entries: [...item.entries].map(shown), truncated: false });
    return send(200, { path, parent, home: HOME, file: shown([name, item]) });
  }
  const { path, name, folder: parent, item } = at(url.searchParams.get("path") ?? body.path);
  if (action === "download") {
    if (!item) throw "missing";
    if (item.kind !== "file") throw "not-a-file";
    const ticket = randomBytes(32).toString("base64url");
    tickets.set(ticket, { name, item });
    return send(200, { url: `/api/files/${ticket}`, name, size: item.size });
  }
  const around = find(parent).item;
  if (!around) throw "missing";
  if (action === "folder") {
    if (item) throw "exists";
    around.entries.set(name, folder(0));
    return send(200, { path });
  }
  if (item && url.searchParams.get("replace") !== "true") throw "exists";
  if (item?.kind === "link") throw "link";
  const chunks = [];
  for await (const chunk of req) { chunks.push(chunk); await wait(chunk.length / 10_000); }
  if (/full/.test(name)) return send(507, { error: "The host could not save the file. Its disk may be full.", code: "failed" });
  around.entries.set(name, file(Buffer.concat(chunks).length, 0, { data: Buffer.concat(chunks) }));
  send(200, { path, size: around.entries.get(name).size });
}

const syncEvent = () => `event: sync\ndata: ${JSON.stringify({ api_version: 2, generated_at: ago(0), services: revisions() })}\n\n`;

createServer(async (req, res) => {
  const url = new URL(req.url, "http://mock");
  const chunks = [];
  const isUpload = req.method === "PUT" && url.pathname.endsWith("/files");
  if (!isUpload) for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString() || "{}") : {};
  const send = (status, json) => { res.writeHead(status, { "content-type": "application/json" }); res.end(json === undefined ? undefined : JSON.stringify(json)); };
  const route = `${req.method} ${url.pathname}`;
  const id = /^\/api\/sessions\/([0-9a-f-]{36})/.exec(url.pathname)?.[1];

  if (route === "GET /api/info") return send(200, { api_version: 2, version: "0.8.0", public_url: "http://127.0.0.1:" + PORT, capabilities: { terminals: true, web_client: true } });
  if (route === "POST /api/web/session/start") return send(200, { flow_id: randomUUID(), public_key: { publicKey: { challenge: randomBytes(32).toString("base64url"), timeout: 60000, allowCredentials: [], userVerification: "required" } } });
  if (route === "POST /api/web/session/finish") {
    signedIn = true;
    isLocked = false;
    if (!passkeys.has(body.credential.id)) passkeys.set(body.credential.id, undefined);
    sessionKey = randomBytes(32).toString("base64url");
    return send(200, { ...whose(), key: sessionKey });
  }
  if (route === "POST /mock/lock") {
    isLocked = true;
    for (const stream of streams) stream.end();
    for (const socket of sockets.clients) socket.terminate();
    return send(200, whose());
  }
  if (route === "POST /mock/vault") {
    let { keys, passwords = [] } = services.vault.payload;
    const count = url.searchParams.get("keys"), many = url.searchParams.get("passwords");
    if (count !== null) keys = Array.from({ length: Number(count) }, (_, n) => demoKeys[n] ?? key(200 + n, `key ${n + 1}`, "ssh-ed25519", `SHA256:${String(n).padStart(43, "k")}`));
    if (url.searchParams.has("damaged")) keys.push({ ...key(400 + keys.length, "old backup key", "ssh-rsa"), encryption: undefined });
    if (many !== null || count === "0") passwords = await Promise.all(Array.from({ length: Number(many) }, (_, n) => demoPasswords[n] ?? password(n + 1, `password ${n + 1}`)));
    services.vault = { ...services.vault, revision: randomUUID(), payload: { keys, passwords } };
    for (const stream of streams) stream.write(syncEvent());
    return send(200, { keys: keys.length, passwords: passwords.length });
  }
  if (req.method === "GET" && url.pathname.startsWith("/api/files/")) {
    // A link has the cookie only, so it has a ticket.
    const ticket = url.pathname.split("/").at(-1), order = tickets.get(ticket);
    tickets.delete(ticket);
    if (!order) return send(404, { error: FAILURES.ticket[1], code: "ticket" });
    const data = order.item.data ?? Buffer.alloc(Math.min(order.item.size, 50_000_000), "x");
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": data.length, "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(order.name)}` });
    return res.end(data);
  }
  if (route === "POST /mock/program") {
    const record = sessions.find((item) => item.session_id === uuid(400 + Number(url.searchParams.get("session"))));
    say(record, url.searchParams.get("says"), url.searchParams.get("text"));
    return send(200, record.activity);
  }
  if (!allowed(req.headers["x-portal-key"])) return send(401, { error: "sign in first" });
  if (route === "GET /api/alerts") {
    const off = mode === "no-output" && { available: false, reason: "This server keeps no output of terminals, so it can't see when a program needs you. The PORTAL_LOGGING_MODE setting on the server decides that." };
    return send(200, { available: true, public_key: "BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs", signed_in_at: ago(9000), devices: alertDevices, ...off });
  }
  if (route === "PUT /api/alerts/device") {
    let device = alertDevices.find((item) => item.this);
    if (!device) alertDevices.push(device = { id: randomUUID(), name: "Chrome on Linux", created_at: ago(0), this: true });
    device.events = body.events;
    return send(200, { device });
  }
  if (route === "POST /api/alerts/test") return alertDevices.some((item) => item.this) ? send(204) : send(404, { error: "alerts are off on this device" });
  if (req.method === "DELETE" && url.pathname.startsWith("/api/alerts/device/")) {
    const at = alertDevices.findIndex((item) => item.id === url.pathname.split("/").at(-1));
    if (at >= 0) alertDevices.splice(at, 1);
    return at < 0 ? send(404, { error: "this device gets no alerts" }) : send(204);
  }
  if (route === "GET /api/web/session") return send(200, whose());
  if (route === "DELETE /api/web/session") {
    signedIn = isLocked = false;
    for (const stream of streams) stream.end();
    return send(204);
  }
  if (route === "POST /api/web/session/confirm/start") return send(200, { flow_id: randomUUID(), public_key: { publicKey: { challenge: randomBytes(32).toString("base64url"), timeout: 60000, allowCredentials: [], userVerification: "required" } } });
  if (route === "POST /api/web/session/confirm/finish") {
    isLocked = false;
    confirmedAt = Date.now();
    if (!passkeys.has(body.credential.id)) passkeys.set(body.credential.id, undefined);
    return send(200, whose());
  }
  if (isLocked) return send(423, { error: "Portal is locked. Reload the page to open it with your passkey.", code: "locked" });
  if (route === "POST /api/web/session/active") return send(204);
  if (route === "GET /api/account") return send(200, { passkeys: keyring.map((item) => ({ ...item, opens_vault: item.opens_vault || Boolean(passkeys.get(item.credential_id)) })), browsers, lock: { after_minutes: lockAfter } });
  if (url.pathname.startsWith("/api/account/")) {
    const item = url.pathname.split("/").at(-1);
    const unconfirmed = () => Date.now() - confirmedAt > 5 * 60_000 && (send(403, { error: "Confirm this with your passkey first.", code: "confirm" }), true);
    if (route === "PUT /api/account/lock") {
      if ((body.after_minutes ?? Infinity) > (lockAfter ?? Infinity) && unconfirmed()) return;
      return send(200, { after_minutes: lockAfter = body.after_minutes });
    }
    if (route === "POST /api/account/passkeys/start") return unconfirmed() || send(200, { flow_id: randomUUID(), public_key: { publicKey: { rp: { name: "Portal" }, user: { id: "AAAA", name: "john", displayName: "john" }, challenge: randomBytes(32).toString("base64url"), pubKeyCredParams: [{ type: "public-key", alg: -7 }], timeout: 60000, attestation: "none", authenticatorSelection: { residentKey: "preferred", userVerification: "required" } } } });
    if (route === "POST /api/account/passkeys/finish") {
      if (unconfirmed()) return;
      passkeys.set(body.credential.id, undefined);
      const made = chosen({ id: randomUUID(), name: body.name || "Security key, 22 Dec 2026", created_at: ago(0), credential_id: body.credential.id }, { opens_vault: false, last_used_at: null });
      keyring.push(made);
      return send(200, { id: made.id, name: made.name });
    }
    if (route.startsWith("DELETE /api/account/browsers/")) { browsers.splice(browsers.findIndex((browser) => browser.id === item), 1); return send(204); }
    const at = keyring.findIndex((passkey) => passkey.id === item);
    if (at < 0) return send(404, { error: "This passkey is not there any more." });
    if (req.method === "PATCH") { keyring[at].name = body.name; return send(200, { id: item, name: body.name }); }
    if (unconfirmed()) return;
    if (keyring.length < 2) return send(409, { error: "This is your only passkey. Add another one first." });
    if (keyring.filter((passkey) => passkey.opens_vault).length < 2 && keyring[at].opens_vault) return send(409, { error: "Only this passkey opens your vault. Let another one open it first." });
    keyring.splice(at, 1);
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
  if (route === "GET /api/hosts/facts") return send(200, { api_version: 2, facts });
  if (route === "GET /api/sessions") return send(200, { api_version: 2, generated_at: ago(0), sessions: sessions.map(({ output, ...item }) => ({ ...item, last_output_at: item.updated_at })) });
  const found = id && sessions.find((item) => item.session_id === id);
  if (id && /\/files(\/|$)/.test(url.pathname)) {
    return files(req, url, found, body, send).catch((code) => {
      if (code?.code === "ECONNRESET") return; // the browser left during an upload
      if (!FAILURES[code]) throw code;
      req.resume();
      send(FAILURES[code][0], { error: FAILURES[code][1], code });
    });
  }
  if (url.pathname.startsWith("/api/sessions/") && url.pathname !== "/api/sessions/terminal") {
    if (!found) return send(404, { error: "session not found" });
    if (req.method === "GET") { res.writeHead(200, { "content-type": "application/octet-stream", "x-portal-truncated": "0" }); return res.end(Buffer.from(found.output).subarray(-Number(url.searchParams.get("bytes") ?? 262144))); }
    if (req.method === "DELETE") { found.active = false; found.ended_at = ago(0); return send(200, { api_version: 2, session_id: id, deleted: true, process_signaled: true }); }
    if (req.method === "PATCH") { found.display_name = body.display_name ?? undefined; return send(200, { api_version: 2, session_id: id, display_name: body.display_name, updated_at: ago(0) }); }
  }
  if (route === "GET /api/vault/passkeys") return send(200, { passkeys: [...passkeys].map(([credential_id, copy]) => ({ credential_id, sealed_secret: copy?.sealed_secret ?? null })) });
  if (route === "DELETE /api/vault/passkeys") {
    if (Object.values(services.vault.payload).some((list) => list.length)) return send(409, { error: "the vault is not empty" });
    for (const id of passkeys.keys()) passkeys.set(id, undefined);
    return send(204);
  }
  if (url.pathname.startsWith("/api/vault/passkeys/")) {
    const credential = url.pathname.split("/").at(-1);
    if (!passkeys.has(credential)) return send(404, { error: "passkey was not found" });
    if (passkeys.get(credential) || [...passkeys.values()].some((copy) => copy && copy.secret_id !== body.secret_id)) return send(409, { error: "the vault already has a secret" });
    passkeys.set(credential, body);
    return send(204);
  }
  send(404, { error: "not found" });
}).on("upgrade", (req, socket, head) => {
  const [, key] = (req.headers["sec-websocket-protocol"] ?? "").split(/, */);
  if (new URL(req.url, "http://mock").pathname !== "/api/sessions/terminal" || !allowed(key) || isLocked) return socket.destroy();
  sockets.handleUpgrade(req, socket, head, (ws) => fakeShell(ws));
}).listen(PORT, "127.0.0.1", () => console.log(`Mock server on http://127.0.0.1:${PORT}`));

const sockets = new WebSocketServer({ noServer: true });
/** Sessions that the owner looks at right now. */
const watching = new Set();

// Hosts that only exist to look at a state: connect to john@changed.test, john@unknown.test ...
const HOSTS = {
  "192.168.1.77": { question: {} }, // the "scratch vm"
  "changed.test": { question: { old_fingerprint: "SHA256:Jq8r0vXk5sLqQeWcVbNmAs9dGhMTz3o2Yw1Zy7n2m6c" } },
  "unknown.test": { error: "ssh-keyscan failed for unknown.test:22: getaddrinfo unknown.test: Name or service not known" },
  "closed.test": { error: "ssh-keyscan failed for closed.test:22: " },
  "blocked.test": { error: "target host 'blocked.test' is not allowed by PORTAL_ALLOWED_TARGETS" },
  "denied.test": { denied: true },
  "nas.home.arpa": { password: true },
  "password.test": { password: true },
  // Its home folder can't be written.
  "readonly.test": { password: true, install: "the folder .ssh can't be made in the home folder there, because the disk is read-only" },
  "silent.test": { silent: true },
};
const TRY = "sudo, passphrase, code, hop, colors, flood, stream 20, links, paths, cd ~/app, wide, full, plain, title x, copy x, bell, work, ask, finish, fail, say x, rest, drop, exit";
/** What a program asks without showing the answer. */
const QUESTIONS = {
  sudo: (user) => `[sudo] password for ${user}: `, passphrase: () => "Enter passphrase for key '/home/john/.ssh/id_ed25519': ", code: () => "Verification code: ", hop: () => "root@db-1.example.net's password: ",
};

function fakeShell(ws) {
  let line = "", secret, signIn, record, paste = true, full = false, size = { cols: 80, rows: 24 }, unacknowledged = 0, resume;
  const say = (message) => ws.send(JSON.stringify(message));
  const send = (bytes) => {
    if (record) record.output = (record.output + bytes.toString()).slice(-2_000_000);
    unacknowledged += bytes.length;
    ws.send(bytes);
  };
  const out = (text) => send(Buffer.from(text));
  const ask = (question, answered) => { out(question); secret = { question, answered }; };
  const prompt = () => out(`${paste ? "\x1b[?2004h" : "\x1b[?2004l"}${PROMPT}`);
  const end = () => { record.active = false; record.ended_at = ago(0); say({ type: "closed" }); ws.close(); };
  // A full-screen program: draws a frame of the size it was told and follows the mouse.
  const draw = () => {
    const rows = Array.from({ length: size.rows - 2 }, (_, y) => `\x1b[${y + 2};1H\x1b[34m│\x1b[0m${y === 1 ? ` full-screen, ${size.cols}x${size.rows}. Press q to leave.` : ""}\x1b[${y + 2};${size.cols}H\x1b[34m│\x1b[0m`);
    out(`\x1b[2J\x1b[H\x1b[34m┌${"─".repeat(size.cols - 2)}┐${rows.join("")}\x1b[${size.rows};1H\x1b[34m└${"─".repeat(size.cols - 2)}┘\x1b[0m\x1b[3;3H`);
  };
  // As the real server: 64 KiB frames, and a pause while the browser is more than 512 KiB behind.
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
    if (Object.hasOwn(QUESTIONS, name)) return ask(QUESTIONS[name](record.target_user), (answer) => {
      if (answer === "wrong") { out("Sorry, try again.\r\n"); return false; }
      out(`mock: that were ${answer.length} characters.\r\n`);
      prompt();
      return true;
    });
    if (name === "drop") return ws.terminate();
    if (name === "stream") return void stream(Number(argument) || 20);
    if (name === "full") { full = true; out("\x1b[?1049h\x1b[?1000h\x1b[?1006h"); return draw(); }
    if (name === "colors") for (let i = 0; i < 16; i++) out(`\x1b[48;5;${i}m  \x1b[0m${i === 7 ? "\r\n" : ""}`);
    else if (name === "flood") for (let i = 0; i < 3000; i++) out(`\x1b[3${i % 8}m${i}\x1b[0m ${"lorem ipsum dolor sit amet ".repeat(4)}\r\n`);
    else if (name === "paths") out("/var/log/syslog  ~/notes.md  src/main.rs:42  ./nothing/here.txt  /etc/nginx  and/or  \x1b]8;;file:///etc/hosts\x1b\\hosts\x1b]8;;\x1b\\\r\n");
    else if (name === "cd") out(`\x1b]2;john@demo: ${argument || "~"}\x07`);
    else if (name === "links") out("https://example.com/path?q=1  src/main.rs:42  \x1b]8;;https://example.org/hidden\x1b\\click me\x1b]8;;\x1b\\  \x1b]8;;file:///etc/passwd\x1b\\not me\x1b]8;;\x1b\\\r\n");
    else if (name === "wide") out("日本語 한국어 | 👩‍👩‍👧‍👦 | 🇫🇮 | é ñ ł | ├──┤ █▓▒░ |  \ue0b0 \uf09b \uf121  | \x1b[3mitalic\x1b[0m \x1b[4munder\x1b[0m \x1b[9mstrike\x1b[0m\r\n");
    else if (name === "plain") paste = !paste;
    else if (name === "title") out(`\x1b]2;${argument}\x07`);
    else if (name === "copy") out(`\x1b]52;c;${Buffer.from(argument).toString("base64")}\x07`);
    else if (name === "bell") out("\x07");
    else if (PROGRAMS[name]) { const { session_id } = record; setTimeout(() => { say(record, name, argument); if (watching.has(session_id)) seen(record); }, 2000); }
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
    const welcome = () => { signIn.done = true; for (const go of signIn.waiting) go(); out(`Welcome to the mock server (${start.cols}x${start.rows}).\r\n\r\n`); prompt(); return true; };
    signIn = { done: known, waiting: [] };
    if (!known && HOSTS[start.target_host]?.password) ask(`${start.target_user}@${start.target_host}'s password: `, (answer) => (answer === "wrong" ? (out("Permission denied, please try again.\r\n"), false) : welcome()));
    else if (!known) welcome();
    if (!known) learn(start, { connected_at: ago(0) });
    if (start.detect_os) setTimeout(() => learn(start, system(start.target_host)), 300);
    announce("sessions");
  };
  let pending;
  ws.on("close", () => { if (record) watching.delete(record.session_id); });
  ws.on("message", (data, binary) => {
    if (binary) {
      seen(record);
      if (full) {
        if (data.toString() === "q") { full = false; out("\x1b[?1006l\x1b[?1000l\x1b[?1049l"); prompt(); }
        else out(`\x1b[4;3H\x1b[KInput: ${JSON.stringify(data.toString())}`);
        return;
      }
      for (const char of data.toString().replace(/\x1b\[20[01]~/g, "").replace(/\x1b\[?[\d;]*[A-Za-z]/g, "")) {
        if (secret && char !== "\x03") {
          if (char !== "\r") { line += char; continue; }
          const { question, answered } = secret, answer = line;
          secret = undefined;
          line = "";
          out("\r\n");
          // Like PAM, it takes a while.
          setTimeout(() => { if (!answered(answer)) ask(question, answered); }, 500);
          continue;
        }
        secret = undefined;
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
    } else if (message.type === "watching") {
      if (message.visible) { watching.add(record.session_id); seen(record); } else watching.delete(record.session_id);
    } else if (message.type === "ping") {
      say({ type: "pong" });
    } else if (message.type === "resize") {
      size = { cols: message.cols, rows: message.rows };
      if (full) draw();
    } else if (message.type === "install_key") {
      const { request_id } = message, error = HOSTS[record.target_host]?.install;
      const go = () => setTimeout(() => say({ type: "install_key_result", request_id, ...(error && { error }) }), 700);
      if (signIn.done) go();
      else signIn.waiting.push(go);
    } else if (message.type === "upload_file") {
      const { request_id, filename } = message;
      setTimeout(() => say({ type: "upload_file_result", request_id, path: `/home/demo/.cache/portal/pastes/${filename}` }), 400);
    }
  });
}
