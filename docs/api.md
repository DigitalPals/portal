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
  "version": "0.7.0",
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
GET    /api/hosts/facts
```

All of them except `/api/info` need a [sign-in](#sign-in).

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
  "version": "0.7.0",
  "public_url": "https://portal.example.ts.net",
  "capabilities": {
    "sync_v2": true,
    "sync_events": true,
    "session_titles": true,
    "key_vault": true,
    "web_client": true
  }
}
```

`web_client` is false in a server that was built without the web client.

## Sync

`/api/sync/v2` stores independent service payloads for `hosts`,
`snippets`, and `vault`. Each service has its own `revision`, `payload`, and
`tombstones` array. `PUT /api/sync/v2` accepts a `services` object whose values
contain `expected_revision`, `payload`, and optional `tombstones`; stale service
revisions return HTTP `409 Conflict`.

`GET /api/sync/v2/events` is an SSE stream. It emits `sync`
events with the latest revisions, so a browser hears it when another one saved something. The stream ends when the login that opened
it ends, as described for terminals below.

The same stream says when something else changed, without saying what: `sessions` for the list of sessions and what runs
in them, and `facts` for [what the server knows about hosts](#host-facts). Browsers then ask for it.

## Vault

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
and `404` for an unknown passkey. A second passkey gets its copy when it is used to
sign in and the vault is then unlocked with the first. A passkey reset removes the copies.
`DELETE /api/vault/passkeys` does so too, to start a new vault. It answers `409` while the vault holds any entry, because that
could need the unlock key. The server never receives the PRF output or the unlock key.

After a passkey reset the vault gets a new unlock key, which does not open the entries that are there. The web client
then asks for the key file once and encrypts the key again, under the same ID, because hosts name that.

## Sessions

`GET /api/sessions` returns the list of sessions. `active=true`, `include_preview`,
and `preview_bytes` are supported query parameters.
Web session previews are capped at 64 KiB before base64 encoding so large
terminal logs do not block session pickers.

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
under the same id, which replaces the recorded output. A session keeps its target:
another `target_host`, `target_port` or `target_user` than `GET /api/sessions` shows
for it is an error, also after it has ended. `flow_control` is described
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
space, no `\` at the end, no control characters and none of ``'`";&<>|(){}``.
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
after signing out, when the sign-in expires and after a passkey reset.

After `started`, `{"type":"ping"}` gets `{"type":"pong"}` back. Page scripts cannot send
WebSocket pings, so this is how the web client notices a connection that died silently.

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
like `ssh-copy-id`. The server waits until the owner has signed in to the host in this terminal, and answers with
`install_key_result`, with an `error` when it failed.

`{"type":"watching","visible":true}` says that the owner is looking at this terminal, and `false` that they are not any
more. What happens in a terminal that somebody looks at needs no alert.

With `"detect_os": true` in the start request the server asks the host which system it runs, once the owner has signed in
to it. The answer is a [host fact](#host-facts).

## Host facts

`GET /api/hosts/facts` returns what the server learned about addresses by connecting to them:
`{"facts": [{"target_user": "john", "target_host": "web-1.example.net", "target_port": 22, "uname": "Linux",
"os_release": "ID=debian", "connected_at": "..."}]}`. `connected_at` is the start of the last new session. Fields that the
server does not know are missing. Facts belong to an address and not to a host in the synced list, so every browser has
them, and saving them never conflicts with an edit.

## Sign-in

```text
POST   /api/web/session/start    {}  -> {"flow_id": "...", "public_key": {...}}
POST   /api/web/session/finish   {"flow_id": "...", "credential": {...}}
                                 -> {"id": "...", "username": "...", "key": "..."} and the cookie
GET    /api/web/session          -> {"id": "...", "username": "..."}, or 401
DELETE /api/web/session          -> 204, and the cookie is cleared
DELETE /api/web/session?everywhere=true
                                 -> 204, and every browser is signed out; or 401
```

- The cookie is `__Host-portal_web` (`portal_web` on a plain-HTTP `*.localhost`
  development server): `HttpOnly`, `SameSite=Strict` and `Secure`.
- The cookie alone is worth nothing, because browsers send it to every port of the
  server's host name. Every request that uses it must also prove the `key`: in the
  header `X-Portal-Key`, or for the terminal WebSocket as the second of the
  subprotocols `portal, <key>`, of which the server selects `portal`. A missing or wrong
  key gives the same `401` as an unknown cookie. The server stores only hashes of both.
- A session ends after 30 days without use and at the latest 90 days after
  sign-in. `GET /api/web/session` moves the 30 days on, at most once a day.
- Signing out ends the session only with a valid key; the cookie is cleared
  anyway. `everywhere=true` ends the sessions of all browsers.
- Every request that uses the cookie must come from the server's own origin,
  including reads and the terminal WebSocket. `Origin` must equal the public URL
  and `Sec-Fetch-Site` must be `same-origin`. One of the two may be missing.
  Anything else gets `403`.

## Web client files

`/`, `/sessions`, `/snippets`, `/vault`, `/settings` and `/t/{id}` return the web
client. Until the owner has a passkey they tell how to make one. A server built
without the client shows a short status page instead. `/assets/*` can be cached forever;
the other files are checked on every visit. All of them carry a strict
Content-Security-Policy, without inline scripts. The server's own
pages, such as `/setup`, do have inline scripts. No site can
show any of these pages in a frame.
