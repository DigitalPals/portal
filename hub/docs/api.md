# Portal Hub API

Portal Hub exposes web APIs for Portal desktop and Android, which sign in with
OAuth, and for its own web client, which signs in with a cookie and a key. The legacy
SSH forced-command CLI remains available for deployments and compatibility.
Clients should request versioned JSON responses and reject unknown API versions.

## Contract Schemas

The canonical Portal Hub API v2 wire contract lives in
`contracts/portal-hub/v2`. It includes JSON Schemas for `/api/info`,
sync v2, session lists/deletes, terminal WebSocket control messages, sync SSE
events, and vault enrollment requests/responses.

Compatibility policy:

- Clients must reject unsupported `api_version` values.
- Clients should tolerate additive fields in responses for a supported API
  version.
- Hub must increment `api_version` for breaking response or request changes.
- Request schemas are stricter than response schemas so unsupported client
  payloads fail early.

## Version

```sh
portal-hub version --json
```

Response:

```json
{
  "version": "0.5.0-beta.6",
  "api_version": 1,
  "metadata_schema_version": 1,
  "min_portal_api_version": 1
}
```

## List Sessions

```sh
portal-hub list --active --include-preview --preview-bytes 524288 --format v1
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

Compatibility notes:

- `api_version` is currently `1`.
- New CLI clients should call `portal-hub list --format v1`.
- `preview_base64` is omitted when `--include-preview` is not set or logging is
  disabled.

## Sync

```sh
portal-hub sync get --format v1
```

Response:

```json
{
  "api_version": 1,
  "generated_at": "2026-04-25T00:00:00Z",
  "revision": "0",
  "profile": {
    "hosts": { "hosts": [], "groups": [] },
    "settings": {},
    "snippets": { "snippets": [] }
  },
  "vault": { "keys": [] }
}
```

Replace the sync profile only when the caller has the latest revision:

```sh
portal-hub sync put --expected-revision 0 --format v1 < sync-request.json
```

The request body is a JSON object with `profile` and `vault` fields. Portal Hub
stores `profile` as readable JSON for hosts, settings, and snippets. The `vault`
field stores encrypted private-key blobs; Portal encrypts and decrypts those
keys locally, so Hub never receives the vault passphrase or decrypted private
keys.

If `--expected-revision` is stale, the command exits non-zero and leaves the
stored profile unchanged.

## Web Auth And HTTPS Sync

Run the web server:

```sh
portal-hub web --bind 0.0.0.0:8080 --public-url https://hub.example.test
```

The owner signs in with passkeys only; passkeys need an HTTPS public URL (or a
`*.localhost` development name). The owner is created from a one-time setup link
that only the local administrator can mint with `portal-hub owner-setup`; see
[integrated-runtime.md](integrated-runtime.md#owner-setup-and-sign-in). Until
then `GET /admin` and `GET /oauth/authorize` ask the user to finish setup in
Portal.

Portal desktop authenticates with OAuth authorization code + PKCE:

```text
GET /oauth/authorize?response_type=code&client_id=portal-desktop&redirect_uri=http://127.0.0.1:PORT/callback&code_challenge=...&code_challenge_method=S256&state=...
POST /oauth/token
```

The browser page served by `GET /oauth/authorize` confirms the owner's passkey
before issuing the OAuth authorization code. The page uses these JSON endpoints:

```text
POST /webauthn/login/start      {"oauth": {...authorize query...}}
POST /webauthn/login/finish     {"flow_id": "...", "credential": {...}}  -> {"redirect_uri": "..."}
GET  /setup?<optional authorize query>#token=<setup token>
POST /webauthn/setup/info       {"token": "..."}  -> {"username": "...", "mode": "setup|add|reset"}
POST /webauthn/setup/start      {"token": "..."}
POST /webauthn/setup/finish     {"flow_id": "...", "credential": {...}, "oauth": {...}|null}
                                -> {"ok": true, "redirect_uri": "..."|null}
```

`/setup` with an authorize query returns an authorization code for that client
after the passkey is registered, so the first visit also signs the client in.

The token response contains a bearer `access_token` and `refresh_token`.
Authenticated clients can call:

```text
GET /api/info
GET /api/me
GET /api/sync
PUT /api/sync
GET /api/sync/v2
PUT /api/sync/v2
GET /api/sync/v2/events
GET /api/vault/passkeys
PUT /api/vault/passkeys/{credential_id}
DELETE /api/vault/passkeys
GET /api/vault/enrollments
POST /api/vault/enrollments
GET /api/vault/enrollments/{id}
POST /api/vault/enrollments/{id}/approve
GET /api/sessions
DELETE /api/sessions/{id}
GET /api/sessions/{id}/output
GET /api/sessions/terminal
```

Where this page says that a request needs a bearer token, the web client's
[session](#web-client-sign-in) works too.

`GET /api/info` is public metadata for desktop onboarding. It returns the Hub
version, public URL, and capability flags so clients can derive OAuth and proxy
settings from a host plus web port.

Example:

```json
{
  "api_version": 2,
  "version": "0.5.0-beta.6",
  "public_url": "https://hub.example.test",
  "capabilities": {
    "sync_v2": true,
    "sync_events": true,
    "web_proxy": true,
    "key_vault": true,
    "vault_enrollment": true,
    "web_client": true
  },
  "ssh_port": 2222,
  "ssh_username": "portal-hub"
}
```

`web_client` is false in a Hub that was built without the web client.

`PUT /api/sync` accepts `expected_revision`, `profile`, and `vault`. A stale
revision returns HTTP `409 Conflict`.

`/api/sync/v2` stores independent service payloads for `hosts`, `settings`,
`snippets`, and `vault`. Each service has its own `revision`, `payload`, and
`tombstones` array. `PUT /api/sync/v2` accepts a `services` object whose values
contain `expected_revision`, `payload`, and optional `tombstones`; stale service
revisions return HTTP `409 Conflict`.

`GET /api/sync/v2/events` is a bearer-authenticated SSE stream. It emits `sync`
events with the latest service revision map so Portal can run background sync
after another device updates the Hub. The stream ends when the login that opened
it ends, as described for terminals below.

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
`DELETE /api/vault/passkeys` does so too, to start a new vault, and it revokes all
vault enrollments. It answers `409` while the vault holds any entry, because that
could need the unlock key. Hub never receives the PRF output or the unlock key.

Portal desktop makes an unlock key of its own, so the two can't open each other's
entries. The web client then asks for the key file once and adds a second entry with
the same `fingerprint`; it leaves the first as it is. Clients that find a key they
can't open try the other entries with its fingerprint. Portal desktop then also looks
for the matching key file on its computer. A desktop that has no unlock key yet does
not make one while the vault holds entries, so it can't add any.

Vault enrollment lets a new device obtain the existing vault unlock key without
Hub seeing that key. Android creates an RSA public/private key pair and calls
`POST /api/vault/enrollments` with `device_name`,
`public_key_algorithm: "RSA-OAEP-SHA256"`, and `public_key_der_base64`.
Portal desktop or the web client lists pending requests with
`GET /api/vault/enrollments`, encrypts its vault unlock key to the device public
key when the owner approves, and calls `POST /api/vault/enrollments/{id}/approve` with
`encrypted_secret_base64`. Android polls `GET /api/vault/enrollments/{id}`,
decrypts the envelope locally, and stores the unlock key in Android Keystore.
Hub stores only public keys, request status, and encrypted envelopes.

`GET /api/sessions` requires a bearer token and returns the versioned session
list used by Portal's active-session picker. `active=true`, `include_preview`,
and `preview_bytes` are supported query parameters.
Web session previews are capped at 64 KiB before base64 encoding so large
terminal logs do not block session pickers.

`DELETE /api/sessions/{id}` requires a bearer token and ends an active Portal
Hub session. Newer Hub sessions store a process group id so Hub can signal the
underlying `dtach` session before removing the active socket and marking the
session ended. Older sessions without that metadata are removed from active
lists by socket and metadata update.

`GET /api/sessions/terminal` upgrades to a bearer-authenticated WebSocket. The
first client message, due within 25 seconds, is a JSON terminal start request with `session_id`,
`target_host`, `target_port`, `target_user`, `cols`, `rows`, and optional
`replay_bytes` and `private_key`. `replay_bytes` controls how many bytes of
stored log output Hub writes before attaching to an existing live session; it
defaults to `0` so web clients resume without replay. With `"attach_only": true` Hub
answers with an error when the session has ended. Without it Hub starts a new session
under the same id, which replaces the recorded output. A session keeps its target:
another `target_host`, `target_port` or `target_user` than `GET /api/sessions` shows
for it is an error, also after it has ended. `flow_control` is described
below. Hub replies with `{"type":"started"}` or `{"type":"error"}`.
Before `started`, Hub may send `{"type":"host_key_verification","host":"example.internal","port":22,"fingerprint":"SHA256:...","key_type":"ssh-ed25519","old_fingerprint":"SHA256:..."}` when the target SSH host key is unknown or changed. The client must answer with `{"type":"host_key_response","accepted":true}` to trust the shown key, or `accepted:false` to deny the connection.
Hub stores only the key it showed and replaces what it knew about that host and
port. A host may have keys of other types; it counts as changed when a stored type
has a different key or when it has none of the stored types any more. Attaching to
a session that is still running asks the host for nothing.
When another question about the same host was answered first, Hub looks at the host
again and may send a second `host_key_verification`. When the old key cannot be
removed from `known_hosts`, Hub trusts nothing and answers with an error. Lines in
that file that start with `@` are never changed: a `@revoked` key gives an error
instead of a question, and SSH itself deals with `@cert-authority`.

`target_host` is a DNS name, an IPv4 address or an IPv6 address without brackets
(`fe80::1%eth0` with a zone). `target_user` is any name that `ssh` accepts, such as
`John Smith` or `DOMAIN\user`, up to 256 characters: no `-` at the start or after a
space, no `\` at the end, no control characters and none of ``'`";&<>|(){}``.
Anything else is refused.

Binary WebSocket messages carry terminal input and output. Resize control
messages use `{"type":"resize","cols":120,"rows":30}`. Hub keeps up to 16 MiB of input
that the program has not read yet. A client that sends more gets an error and is
disconnected; the session goes on.

A client that starts with `"flow_control": true` reports the output it has
processed with `{"type":"ack","bytes":65536}`, where `bytes` counts what was
processed since the previous `ack`. While more than 512 KiB is unacknowledged, Hub
stops reading and the program on the target waits. That keeps Ctrl+C quick during
a flood of output. Input, resizing and uploads go on. When the session ends, Hub
sends the last output without waiting for an `ack`. Without the flag Hub never
pauses. Older Hubs ignore both the flag and `ack`.

When the login behind the socket ends, Hub drops the connection without a WebSocket
Close message; the session itself goes on. Connecting again then gives `401`. For
the web client that is after signing out or when its session expires, for apps only
after a passkey reset: an expired access token does not close a terminal.

After `started`, `{"type":"ping"}` gets `{"type":"pong"}` back. Page scripts cannot send
WebSocket pings, so this is how the web client notices a connection that died silently.

After `started`, clients may upload a clipboard image or other temporary file
with `{"type":"upload_file","request_id":"...","filename":"portal-paste-....png","contents_base64":"..."}`.
Hub opens a short non-interactive SSH command to the target, writes the decoded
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

## Web client sign-in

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
  development Hub): `HttpOnly`, `SameSite=Strict` and `Secure`.
- The cookie alone is worth nothing, because browsers send it to every port of the
  Hub's host name. Every request that uses it must also prove the `key`: in the
  header `X-Portal-Key`, or for the terminal WebSocket as the second of the
  subprotocols `portal, <key>`, of which Hub selects `portal`. A missing or wrong
  key gives the same `401` as an unknown cookie. Hub stores only hashes of both.
- A session ends after 30 days without use and at the latest 90 days after
  sign-in. `GET /api/web/session` moves the 30 days on, at most once a day.
- Signing out ends the session only with a valid key; the cookie is cleared
  anyway. `everywhere=true` ends the sessions of all browsers and leaves apps alone.
- Every request that uses the cookie must come from the Hub's own origin,
  including reads and the terminal WebSocket. `Origin` must equal the public URL
  and `Sec-Fetch-Site` must be `same-origin`. One of the two may be missing.
  Anything else gets `403`.
- A request with an `Authorization` header is judged by that header alone.
- A sign-in started here cannot be finished at `/webauthn/login/finish`, nor the
  other way round.

## Web client files

`/`, `/sessions`, `/snippets`, `/vault`, `/settings` and `/t/{id}` return the web
client. Until there is an owner they redirect to `/admin`. A Hub built without the
client shows a short status page there instead. `/assets/*` can be cached forever;
the other files are checked on every visit. All of them carry a strict
Content-Security-Policy, without inline scripts. Hub's own pages (`/admin`,
`/setup`, `/oauth/authorize`, `/pair/android`) do have inline scripts. No site can
show any of these pages in a frame.

## Attach

```sh
portal-hub attach \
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
portal-hub doctor --json
```

Reports dependency and state directory checks. A non-zero exit code means one or
more checks failed.

## Prune

```sh
portal-hub prune --dry-run
portal-hub prune --ended-older-than-days 14 --max-log-bytes 16777216
```

Prune prints a JSON report with deleted sessions, truncated logs, and reclaimed
bytes.
