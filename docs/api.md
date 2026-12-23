# API

The web client uses this API, and it ships inside the same server. There are no other clients. The API is described here
for who works on Portal; it can change with any release.

JSON Schemas for `/api/info`, sync, sessions and the terminal are in [`server/contracts/v2`](../server/contracts/v2).
The tests of the server and the web client use them. Requests are checked more strictly than answers: an answer may have
more fields than the schema names.

# Command line

## Version

```sh
portal version --json
```

Response:

```json
{
  "version": "0.8.0",
  "api_version": 1,
  "metadata_schema_version": 2
}
```

## List Sessions

```sh
portal list --active --include-preview --preview-bytes 524288 --format v1
```

Response:

```json
{
  "api_version": 1,
  "generated_at": "2026-04-25T00:00:00Z",
  "sessions": [
    {
      "schema_version": 1,
      "session_id": "00000000-0000-0000-0000-000000000001",
      "session_name": "portal-00000000-0000-0000-0000-000000000001",
      "target_host": "example.internal",
      "target_port": 22,
      "target_user": "john",
      "created_at": "2026-04-25T00:00:00Z",
      "updated_at": "2026-04-25T00:10:00Z",
      "ended_at": null,
      "active": true,
      "last_output_at": "2026-04-25T00:09:59Z",
      "preview_base64": "Li4u",
      "preview_truncated": false
    }
  ]
}
```

Notes:

- Without `--format v1` the output is a bare array, as in old versions.
- `preview_base64` is omitted when `--include-preview` is not set or logging is
  disabled.

## Attach

```sh
portal attach \
  --session-id 00000000-0000-0000-0000-000000000001 \
  --target-host example.internal \
  --target-port 22 \
  --target-user john \
  --cols 120 \
  --rows 30
```

Attach uses the process standard input/output as the terminal stream. Closing
the client detaches. Exiting the remote shell ends the session. Starting an
ended session again on another target is an error.

## Doctor

```sh
portal doctor --json
```

Reports dependency and state directory checks. A non-zero exit code means one or
more checks failed.

## Prune

```sh
portal prune --dry-run
portal prune --ended-older-than-days 14 --max-log-bytes 16777216
```

Prune prints a JSON report with deleted sessions, truncated logs, and reclaimed
bytes.

# HTTP

```text
GET    /api/info
GET    /api/me
GET    /api/sync/v2
PUT    /api/sync/v2
GET    /api/sync/v2/events
GET    /api/vault/passkeys
PUT    /api/vault/passkeys/{credential_id}
DELETE /api/vault/passkeys
GET    /api/sessions
PATCH  /api/sessions/{id}
DELETE /api/sessions/{id}
GET    /api/sessions/{id}/output
GET    /api/sessions/terminal
GET    /api/sessions/{id}/files
PUT    /api/sessions/{id}/files
POST   /api/sessions/{id}/files/folder
POST   /api/sessions/{id}/files/download
GET    /api/files/{ticket}
GET    /api/hosts/facts
GET    /api/account
POST   /api/account/passkeys/start
POST   /api/account/passkeys/finish
PATCH  /api/account/passkeys/{id}
DELETE /api/account/passkeys/{id}
DELETE /api/account/browsers/{id}
PUT    /api/account/lock
GET    /api/alerts
PUT    /api/alerts/device
DELETE /api/alerts/device/{id}
POST   /api/alerts/test
```

All of them except `/api/info` need a [sign-in](#sign-in), and answer `423` while the browser is [locked](#lock).

## Setup

The owner's passkey starts from a one-time link, see [server.md](server.md#owner-setup-and-sign-in). Its page uses:

```text
GET  /setup#token=<setup token>
POST /webauthn/setup/info       {"token": "..."}  -> {"username": "...", "mode": "setup|add|reset"}
POST /webauthn/setup/start      {"token": "..."}  -> {"flow_id": "...", "public_key": {...}}
POST /webauthn/setup/finish     {"flow_id": "...", "credential": {...}}  -> {"ok": true}
```

## Information

`GET /api/info` needs no sign-in:

```json
{
  "api_version": 2,
  "version": "0.8.0",
  "public_url": "https://portal.example.ts.net",
  "capabilities": {
    "sync_v2": true,
    "sync_events": true,
    "session_titles": true,
    "key_vault": true,
    "terminals": true,
    "web_client": true
  }
}
```

`web_client` is false in a server that was built without the web client. `terminals` is false while the server can't open
new terminals, because it needs a [`portal keep`](server.md#portal-keep) that is not running or does not fit.

## Sync

`/api/sync/v2` stores independent service payloads for `hosts`,
`snippets`, and `vault`. Each service has its own `revision`, `payload`, and
`tombstones` array. `PUT /api/sync/v2` accepts a `services` object whose values
contain `expected_revision`, `payload`, and optional `tombstones`; stale service
revisions return HTTP `409 Conflict`.

`GET /api/sync/v2/events` is an SSE stream. It emits `sync`
events with the latest revisions, so a browser hears it when another one saved something. The stream ends when the login that opened
it ends or locks, as described for terminals below.

The same stream says when something else changed, without saying what: `sessions` for the list of sessions and what runs
in them, and `facts` for [what the server knows about hosts](#host-facts). Browsers then ask for it.

## Vault

The payload of the `vault` service has the lists `keys` and `passwords`. The second is missing in a vault that never had
one. Every entry has an `id`, a `name`, dates and `encryption`: Argon2id over the unlock key of the vault, then
XChaCha20-Poly1305. The browser does that, and the server cannot read an entry. A key also shows its type, public key and
fingerprint. Of a password only the name and the dates are readable. What is encrypted is
`{"id": "…", "name": "…", "password": "…"}`, filled up with spaces to a multiple of 256 bytes, so that its length does
not tell how long the password is. The web client refuses a password that has another `id` or `name` inside than outside,
so renaming one encrypts it again. It refuses a key that does not have the fingerprint that the entry names.

A host with `"auth": {"type": "password"}` can name a password of the vault in `vault_password_id`. Without it the owner
types the password. Nothing is ever filled in by the server, and by the web client only after a tap.

The web client opens the vault with the owner's passkey alone. It asks the
passkey for a WebAuthn PRF output (`eval.first` is the UTF-8 text `Portal vault`),
derives an AES-256-GCM key from it (HKDF-SHA256 without salt, info
`Portal vault secret`) and seals the vault unlock key with that.
`GET /api/vault/passkeys` returns
`{"passkeys": [{"credential_id": "…", "sealed_secret": "…"}]}` with every passkey
of the owner; `sealed_secret` is `null` for one that cannot open the vault yet.
`PUT /api/vault/passkeys/{credential_id}` stores `sealed_secret` (base64 of the
12-byte IV and the ciphertext) and `secret_id`, a hash that only tells whether two
passkeys hold the same unlock key. The first copy stays: the answer is `204`, or
`409` when this passkey has its copy or `secret_id` differs from the one in use,
and `404` for an unknown passkey. A passkey that is added in the settings gets its copy right away. One from
a setup link gets it there later, or when it is used to sign in and the vault is then unlocked with the first. A passkey
reset removes the copies, and removing one passkey removes its copy.
`DELETE /api/vault/passkeys` does so too, to start a new vault. It answers `409` while the vault holds any entry, because that
could need the unlock key: a key, a password, or anything in a list that this server does not know. The server never
receives the PRF output or the unlock key.

After a passkey reset the vault gets a new unlock key, which does not open the entries that are there. The web client
then asks for the key file or the password once and encrypts it again, under the same ID, because hosts name that.

## Sessions

`GET /api/sessions` returns the list of sessions. `active=true`, `include_preview`,
and `preview_bytes` are supported query parameters.
Web session previews are capped at 64 KiB before base64 encoding so large
terminal logs do not block session pickers.

A running session has an `activity` when its program said something about itself:

```json
{
  "state": "blocked",
  "kind": "permission",
  "app": "claude-code",
  "message": "Run cargo test?",
  "since": "2026-12-22T20:00:00Z",
  "needs_you": true,
  "window_title": "Fix the parser"
}
```

- `state` is `idle`, `working`, `blocked`, `done` or `error`, as the
  [Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status) (OSC 7501) says it. `kind` tells
  what a `blocked` program waits for: `permission`, `question` or `auth`. A command that ran for 30 seconds or longer and
  has ended counts as `done` or `error`, with its name in `title`.
- A program can also report for its workers. Then this is the one that matters most: what needs the owner, then errors,
  results, work and rest. The result of a worker does not count while its program goes on working.
- `needs_you` is there from the moment something happens that the owner should see until they look at the terminal, in any
  browser, or type in it. A `blocked` program that was seen and not answered stays `blocked` without `needs_you`. `done`
  and `error` go when they were seen.
- `title`, `message` and `window_title` come from programs on the host. They are one line, without control characters and
  invisible ones, and cut when they are long. `progress` is a percentage. Every field can be missing.

`DELETE /api/sessions/{id}` ends a session. `PATCH /api/sessions/{id}` with `{"display_name": "…"}` names it, and
`null` takes the name away.

## Terminal

`GET /api/sessions/terminal` upgrades to a WebSocket. The
first client message, due within 25 seconds, is a JSON terminal start request with `session_id`,
`target_host`, `target_port`, `target_user`, `cols`, `rows`, and optional
`replay_bytes` and `private_key`. `replay_bytes` controls how many bytes of
stored log output the server writes before attaching to an existing live session; it
defaults to `0` so web clients resume without replay. With `"attach_only": true` the server
answers with an error when the session has ended. Without it the server starts a new session
under the same id, which replaces the recorded output. A session keeps its target. One that is
running opens by its id alone: another `target_host`, `target_port` or `target_user` than
`GET /api/sessions` shows for it changes nothing. Once it has ended, that is an error. `flow_control` is described
below. The server replies with `{"type":"started"}` or `{"type":"error"}`.
Before `started`, the server may send `{"type":"host_key_verification","host":"example.internal","port":22,"fingerprint":"SHA256:...","key_type":"ssh-ed25519","old_fingerprint":"SHA256:..."}` when the target SSH host key is unknown or changed. The client must answer with `{"type":"host_key_response","accepted":true}` to trust the shown key, or `accepted:false` to deny the connection.
The server stores only the key it showed and replaces what it knew about that host and
port. A host may have keys of other types; it counts as changed when a stored type
has a different key or when it has none of the stored types any more. Attaching to
a session that is still running asks the host for nothing.
When another question about the same host was answered first, the server looks at the host
again and may send a second `host_key_verification`. When the old key cannot be
removed from `known_hosts`, the server trusts nothing and answers with an error. Lines in
that file that start with `@` are never changed: a `@revoked` key gives an error
instead of a question, and SSH itself deals with `@cert-authority`.

`target_host` is a DNS name, an IPv4 address or an IPv6 address without brackets
(`fe80::1%eth0` with a zone). `target_user` is any name that `ssh` accepts, such as
`John Smith` or `DOMAIN\user`, up to 256 characters: no `-` at the start or after a
space, no `\` at the end, none of ``'`";&<>|(){}``, and no control characters or others that nobody can see.
Anything else is refused. Some versions of `ssh`, such as Ubuntu's, also refuse `\` and `$` and say so in the terminal.

Binary WebSocket messages carry terminal input and output. Resize control
messages use `{"type":"resize","cols":120,"rows":30}`. The server keeps up to 16 MiB of input
that the program has not read yet. A client that sends more gets an error and is
disconnected; the session goes on.

A client that starts with `"flow_control": true` reports the output it has
processed with `{"type":"ack","bytes":65536}`, where `bytes` counts what was
processed since the previous `ack`. While more than 512 KiB is unacknowledged, the server
stops reading and the program on the target waits. That keeps Ctrl+C quick during
a flood of output. Input, resizing and uploads go on. When the session ends, the server
sends the last output without waiting for an `ack`. Without the flag the server never
pauses.

When the login behind the socket ends, the server drops the connection without a WebSocket
Close message; the session itself goes on. Connecting again then gives `401`. That is
after signing out here or from another browser, when the sign-in expires, when the passkey that signed in is
removed and after a passkey reset. The same happens when the login [locks](#lock), and connecting again then gives `423`.

After `started`, `{"type":"ping"}` gets `{"type":"pong"}` back. Page scripts cannot send
WebSocket pings, so this is how the web client notices a connection that died silently.

When the server stops, it also drops the connection without a word. `{"type":"closed"}` only comes when the session is
over, so a client that did not get it connects again.

After `started`, clients may upload a clipboard image or other temporary file
with `{"type":"upload_file","request_id":"...","filename":"portal-paste-....png","contents_base64":"..."}`.
The server opens a short non-interactive SSH command to the target, writes the decoded
bytes to the target's private Portal paste cache, and replies with
`{"type":"upload_file_result","request_id":"...","path":"/home/user/.cache/portal/pastes/..."}`.
Failures return the same result type with an `error` string instead of `path`. A file
can be 48 MiB at most.

`GET /api/sessions/{id}/output?bytes=N` returns the last `N` bytes of a session's
recorded output as raw terminal data (`application/octet-stream`). `N` defaults to
256 KiB and is capped at 2 MiB. The recorder's own first and last line are left
out. `x-portal-truncated` is `1` when older output was cut off; the body then
starts on a new line, or at an escape sequence when there is no new line nearby.
The response has an `ETag`, so asking again costs little until there is new
output. An unknown session gives `404`, a session without a log an empty body.
These requests are not in the audit log.

`{"type":"install_key","request_id":"...","public_key":"ssh-ed25519 AAAA..."}` lets the host accept a key from now on,
like `ssh-copy-id`. The server waits up to five minutes until the owner has signed in to the host in this terminal, and
answers with `install_key_result`, with an `error` for the owner when it failed. It stops waiting when the socket closes or
its login ends, so a client that connects again has to ask again. The key goes over the connection of the terminal; nobody
signs in for it. `public_key` is a type, a key and an optional name with one space between them. Options, control characters
and types that OpenSSH does not sign in with are refused. The key gets a line of its own at the end of
`~/.ssh/authorized_keys` (`/etc/dropbear/authorized_keys` for root on OpenWrt), once. When it is there already with
limits such as `from=` or `command=`, nothing changes and that is an error. The host needs `/bin/sh`. The audit log gets an
event `key_install` with the address, the fingerprint and whether it worked.

`{"type":"watching","visible":true}` says that the owner is looking at this terminal, and `false` that they are not any
more. What happens in a terminal that somebody looks at needs no alert.

With `"detect_os": true` in the start request the server asks the host which system it runs and what it calls itself, once
the owner has signed in to it. The answer is a [host fact](#host-facts).

## Files

Files on the host of a running session, over the SSH connection of its terminal (SFTP). Nobody signs in again, no key is
needed, and what is allowed is what the user of that terminal may do. A connection that is gone is an error, never a new
sign-in.

A `path` is UTF-8. `~` is the home folder and `~/notes.md` a file in it. An empty path is the folder of the shell when the
server knows it, and else the home folder. A relative path needs the folder of the shell. `.` and `..` are taken out by the text
of the path alone, so the way up from a link is the way it came.

`GET /api/sessions/{id}/files?path=` tells what is there:

```json
{
  "path": "/home/john", "parent": "/home", "home": "/home/john",
  "entries": [
    {"name": "src", "kind": "folder", "modified": "2026-12-22T20:00:00Z"},
    {"name": "notes.md", "kind": "file", "size": 1204, "modified": "2026-12-22T20:00:00Z"},
    {"name": "current", "kind": "link", "folder": true, "modified": "2026-12-22T20:00:00Z"}
  ],
  "truncated": false
}
```

`kind` is `folder`, `file`, `link` or `other`: a device, a socket, or something with a name that is no UTF-8. `folder` is true for a
link that leads to a folder. The size and date of a link are those of what it leads to, and are missing when it leads
nowhere. The root has no `parent`. After 10,000 entries the list stops and `truncated` is true. For a path that is a file the answer
has `"file": {…}` instead of `entries` and `truncated`. The optional parameter `shell` is where the client thinks that the shell is,
for when the server does not know: many shells only say it in the title of the window.

`PUT /api/sessions/{id}/files?path=&replace=` stores the body at the full path of a file, of any size. The request needs a
`Content-Length`. The answer is `{"path": "...", "size": 1204}`. The server writes to a hidden file in the same folder,
`.portal-upload-…`, and gives it its name when it is complete. When the upload stops, it removes that file. Something that has the
name already is a `409` with the code `exists`. With `replace=true` a file makes room, and the new one gets its permissions and, where
the host allows that, its owner and group. A link is never replaced, and neither is what it leads to.

`POST /api/sessions/{id}/files/folder {"path": "..."}` makes a folder and answers `{"path": "..."}`.

A download takes two steps, because a link cannot send the session key. `POST /api/sessions/{id}/files/download
{"path": "..."}` answers `{"url": "/api/files/<ticket>", "name": "notes.md", "size": 1204}`. `GET` on that address gives the file as an
attachment that no browser runs as a page. The ticket is random, works once and for 60 seconds, and only with the cookie
of the login that asked for it, from the server's own origin. A download that breaks off is shorter than its `Content-Length`,
which the server sends when it knows the size.

At most five transfers of a session run at the same time, and the next ones wait. A transfer ends when the login ends, when the
browser goes away, when the server stops, and when nothing has moved for a minute. One that runs when the login
[locks](#lock) goes on. When the session itself ends during an upload, nobody can reach the host any more, and
`.portal-upload-…` stays there. Uploads, downloads and new folders
are in the audit log with the path and the size.

Errors are `{"error": "...", "code": "..."}`:

| Status | Code | When |
| --- | --- | --- |
| 404 | `session` | There is no such session, or it has ended |
| 409 | `sign-in` | Nobody has signed in to the host in that terminal yet |
| 404 | `missing` | Nothing is at that path |
| 403 | `denied` | The user of the terminal has no permission |
| 409 | `exists` | The name is taken |
| 409 | `not-a-file` | A folder or a device, where a file is needed |
| 409 | `link` | The name to replace is a link |
| 409 | `folder` | A relative path, and the server does not know where the shell is |
| 400 | `path` | No path, or a name that is too long |
| 411 | `length` | An upload without `Content-Length` |
| 400, 408, 503 | `stopped` | The upload broke off, stood still for a minute, or the server stops |
| 507, 502 | `failed` | The host could not do it. SFTP does not say why; for an upload it is often a full disk |
| 502, 504 | `no-sftp`, `crowded`, `lost`, `silent`, `nonsense` | The host has no SFTP server, allows no more sessions over one connection, is gone, does not answer, or answers nonsense |
| 404 | `ticket` | The download link was used, is too old, or belongs to another login |

## Host facts

`GET /api/hosts/facts` returns what the server learned about addresses by connecting to them:
`{"facts": [{"target_user": "john", "target_host": "web-1.example.net", "target_port": 22, "uname": "Linux",
"node": "web-1", "os_release": "ID=debian", "connected_at": "..."}]}`. `node` is what the machine calls itself (`uname -n`), and
`connected_at` is the start of the last new session. Fields that the server does not know are missing. Facts belong to an address and not to a host in the synced list, so every browser has
them, and saving them never conflicts with an edit.

## Alerts

The server tells browsers with [Web Push](https://www.rfc-editor.org/rfc/rfc8030) when a terminal needs the owner, also
when Portal is closed.

```text
GET    /api/alerts               -> {"available": true, "public_key": "...", "signed_in_at": "...", "devices": [
                                      {"id": "...", "name": "Chrome on Android", "created_at": "...", "this": true,
                                       "events": {"attention": true, "commands": true, "bell": false}}]}
PUT    /api/alerts/device        {"subscription": {...}, "events": {...}}  -> {"device": {...}}
DELETE /api/alerts/device/{id}   -> 204, or 404
POST   /api/alerts/test          -> 204 once the push service has taken an alert for this browser
```

- `available` is false, with a `reason` in words, when the server keeps no output (`PORTAL_LOGGING_MODE=disabled`). `PUT`
  then answers `409`.
- `public_key` belongs in `applicationServerKey` when the browser subscribes. `subscription` is what
  `PushSubscription.toJSON()` returns. A browser has one device; `PUT` again changes it. The address must be one of the
  push services of Google, Mozilla, Apple or Microsoft, or the answer is `400`.
- A device belongs to the sign-in that made it and goes when that ends. `signed_in_at` lets a browser tell a new sign-in,
  after which it subscribes again, from a device that the owner removed elsewhere.
- `attention`: a program is blocked, done or has failed, or asks for a notification itself (OSC 9, 99 and 777).
  `commands`: a command that ran for 30 seconds or longer has ended. That needs a shell that marks its commands
  (OSC 133), as fish does. `bell`: a terminal rings.
- Nothing is sent about a terminal that somebody looks at, nor about a state that changes back within two seconds. A
  newer alert about a terminal replaces the older one. Between two alerts of one terminal are at least 30 seconds, and more
  each time until the owner looks; something more important does not wait.
- An alert that cannot be delivered is tried four more times within 45 minutes. A push service that answers `404` or `410`
  ends the subscription.
- `POST /api/alerts/test` answers `404` when alerts are off on this browser, `410` when the browser gave its address up,
  and `502` with the reason when the push service cannot be reached.

The message is encrypted for the browser and holds `title` (the name of the terminal, never text of a program), `body`,
`session` and `waiting`: the sessions that need the owner at that moment.

## Sign-in

```text
POST   /api/web/session/start    {}  -> {"flow_id": "...", "public_key": {...}}
POST   /api/web/session/finish   {"flow_id": "...", "credential": {...}, "device": {"installed": false, "touch": false}}
                                 -> {"id": "...", "username": "...", "key": "...", "lock_after_minutes": 60} and the cookie
GET    /api/web/session          -> {"id": "...", "username": "...", "lock_after_minutes": 60, "locked": true}, or 401
DELETE /api/web/session          -> 204, and the cookie is cleared
DELETE /api/web/session?everywhere=true
                                 -> 204, and every browser is signed out; or 401, or 423
POST   /api/web/session/confirm/start    {}  -> like /start
POST   /api/web/session/confirm/finish   like /finish, and with "only_open": true for the lock
                                 -> like GET /api/web/session
POST   /api/web/session/active   {"installed": false, "touch": false}  -> 204
```

- The cookie is `__Host-portal_web` (`portal_web` on a plain-HTTP `*.localhost`
  development server): `HttpOnly`, `SameSite=Strict` and `Secure`.
- The cookie alone is worth nothing, because browsers send it to every port of the
  server's host name. Every request that uses it must also prove the `key`: in the
  header `X-Portal-Key`, or for the terminal WebSocket as the second of the
  subprotocols `portal, <key>`, of which the server selects `portal`. A missing or wrong
  key gives the same `401` as an unknown cookie. The server stores only hashes of both.
- A session ends after 30 days without use and at the latest 90 days after
  sign-in. `GET /api/web/session` and `active` move the 30 days on, at most once a day.
- `device` says what a user agent does not: `installed` for a window of the installed app, and `touch` for a phone or
  tablet. An iPad calls itself a Mac. It is for the name in the list of browsers and for how the lock starts.
- Signing out ends the session only with a valid key; the cookie is cleared
  anyway. `everywhere=true` ends the sessions of all browsers.
- Every request that uses the cookie must come from the server's own origin,
  including reads and the terminal WebSocket. `Origin` must equal the public URL
  and `Sec-Fetch-Site` must be `same-origin`. One of the two may be missing.
  Anything else gets `403`.

### Confirming

`confirm` is a passkey ceremony by a browser that is signed in. It proves that the owner is there now. It makes no new
login: only the login that started it can finish it, and only that one is confirmed, for five minutes. When the login was
[locked](#lock), or the page was and says so with `only_open`, it only opens it and confirms nothing. What needs a
confirmation answers
`403` with `"code": "confirm"` without it: adding a passkey, removing one, and a later lock or none. Signing in
does not count as confirming. A passkey that is not accepted gives `400`; `401` means that the login itself has ended.

### Lock

Each login can lock after a time without the owner. It then answers every request with `423` and `"code": "locked"`, except
`GET /api/web/session` (with `"locked": true`), confirming and signing itself out. Its terminals and event streams
disconnect: with the first request that finds it locked, or else within a minute. The sessions go on, and so do uploads and
downloads that are under way. Confirming opens it again.

- The server decides. The client says with `active` that somebody touched, typed or clicked, at most once a minute. A page
  that only stays open says nothing. `active` can't open a locked login.
- A phone or tablet starts with an hour, a computer never locks unless the owner chooses it. `lock_after_minutes` is missing
  when it never locks.
- The server measures the time with its clock and with the time since its computer started, and the longer one counts. A
  clock that is set back and a restart of the server open nothing. After a restart of the computer nobody can tell how long
  it was, so a login that can lock is locked then.
- Logins from version 0.7 have no last use either: on phones and tablets they ask for the passkey once.

## Passkeys and browsers

`GET /api/account` lists them for the settings:

```json
{
  "passkeys": [
    {
      "id": "...", "name": "Google Password Manager", "created_at": "...", "last_used_at": "...",
      "opens_vault": true, "credential_id": "...", "this": true
    }
  ],
  "browsers": [
    {"id": "...", "name": "Chrome on Android, installed app", "created_at": "...", "last_seen_at": "...", "locked": false, "this": true}
  ],
  "lock": {"after_minutes": 60}
}
```

`this` is the passkey that signed in here, and this browser. `opens_vault` says that the passkey has its
[copy](#vault) of the vault's unlock key. `last_seen_at` is when somebody last used that browser. The IDs are random. They
are no part of a token, nor of a hash of one.

```text
POST   /api/account/passkeys/start    {}  -> {"flow_id": "...", "public_key": {...}}
POST   /api/account/passkeys/finish   {"flow_id": "...", "credential": {...}, "name": "..."}  -> {"id": "...", "name": "..."}
PATCH  /api/account/passkeys/{id}     {"name": "..."}  -> {"id": "...", "name": "..."}
DELETE /api/account/passkeys/{id}     -> 204, 404 or 409
DELETE /api/account/browsers/{id}     -> 204 or 404
PUT    /api/account/lock              {"after_minutes": 60}  -> {"after_minutes": 60}
```

- Adding and removing need a [confirmation](#confirming), also at the last step. When it ran out in between, `finish` answers `403` and
  keeps the ceremony, so the same passkey can be sent again.
- Without a `name` the passkey is called after the password manager that made it, or else after the browser and the date.
  Names have 60 characters at most.
- `409` for the last passkey, and for the last one that opens a vault with anything in it.
- Removing a passkey removes its copy of the vault's unlock key and ends the logins it made. Logins from version 0.7 that
  do not say which passkey made them end too. In other logins its word no longer counts: what it confirmed is not confirmed
  any more, and those that can lock are locked.
- Signing a browser out ends its login at once, like signing out there.
- `after_minutes` is 15, 60, 480, 1440 or `null` for never, for this browser only. Anything later than now needs a
  confirmation.

## Web client files

`/`, `/sessions`, `/snippets`, `/vault`, `/settings` and `/t/{id}` return the web
client. Until the owner has a passkey they tell how to make one. A server built
without the client shows a short status page instead. `/assets/*` can be cached forever;
the other files are checked on every visit. All of them carry a strict
Content-Security-Policy, without inline scripts. The server's own
pages, such as `/setup`, do have inline scripts. No site can
show any of these pages in a frame.
