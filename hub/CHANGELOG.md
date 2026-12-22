# Changelog

## Unreleased (shared Portal version, from 0.6.19)

- The Hub serves a web client: open its address in a browser and sign in with your
  passkey. The browser gets a session cookie, never a token, and a key without which
  the cookie is worth nothing. You can sign out one browser or all of them.
- The web client opens the key vault with the passkey alone, so the Hub needs no Portal
  desktop. The Hub stores the vault's unlock key only as the passkey sealed it. A key
  that Portal desktop added asks for its key file once; the desktop keeps its own copy.
  This needs a passkey with the PRF extension; the common password managers and most
  security keys have it. The setup page warns when a new passkey can't do this.
- You can remove the vault in the web client and start a new one.
- When Portal desktop can't open a vault key, for example one that the web client added,
  it tries another entry of the same key and then the matching key file on its computer.
  It now also recognises key files with a passphrase.
- Signing out, expiry and a passkey reset disconnect the terminals and event streams
  that were opened with that login. The sessions on the Hub go on.
- The Hub stores only the SSH host key that you were shown. Before, it stored all keys
  of the host. A host with a changed key of one stored type is no longer trusted
  because another type still matches. An accepted key replaces the old one for that
  host only, or it is not trusted; before, one unreadable line in `known_hosts` kept
  the old key trusted. A revoked key gives a clear error.
- Opening a session that is still running no longer asks its host for keys, so it
  works while the host is unreachable or limits connections.
- Host names, addresses and user names are checked before they reach SSH. User names
  can be anything `ssh` accepts, such as `John Smith` or `DOMAIN\user`.
- An ended session no longer starts again on another host, port or user. Before, it was
  then listed under the wrong name.
- A client can ask to open a session only when it is still running (`attach_only`), so
  that it never starts a new one over the output of the old one by accident.
- An image upload can be 48 MiB. Above about 12 MiB it broke the connection before.
- Security limits: a terminal must send its start request within 25 seconds, targets
  cannot fill the Hub's memory with command output, 16 MiB of input can wait for a
  program that does not read, unfinished sign-ins and Android pairing codes are shared
  out per device, failed sign-ins and pairing codes no longer pile up in the database,
  only a page on the Hub's own port can ask for its passkey, and no site can show the
  Hub's pages in a frame.
- `GET /api/sessions/{id}/output` returns the end of a session's output as raw
  bytes.
- Terminal WebSocket: optional flow control (`flow_control` and `ack`) keeps Ctrl+C
  quick during a flood of output, a single keystroke's echo no longer waits 4 ms,
  a big paste no longer blocks the connection, and the last output before a
  session ends is always delivered.
- Two devices that save the same data at the same moment can no longer overwrite
  each other: the second one gets a revision conflict.
- The owner signs in with passkeys only. Password sign-up and sign-in
  (`/auth/register`, `/auth/login`) and `bootstrap-owner` are removed.
- Added `portal-hub owner-setup --mode setup|add|reset`: one-time, single-use
  setup links (30 minutes, stored as hashes) for creating the owner, adding a
  passkey and recovery over SSH. `/setup` creates the passkey and can sign the
  calling client in through OAuth PKCE in the same visit.
- `bootstrap-status` and `doctor` report `owner_ready`.
- An owner from a password-based Hub enrolls a passkey through `setup`; its
  password hash is erased.
- Portal Hub is versioned and released together with Portal from the Portal
  repository; the standalone repository is retired.

## 0.5.0-beta.14 - 2026-04-29

- Added Android QR pairing for vault access.
- Added Android vault enrollment lifecycle APIs and event notifications.
- Added cross-repository contract and pairing smoke checks.
- Documented the Portal Hub LXC staging target for human release validation.

## 0.5.0-beta.12 - 2026-04-28

- Store and signal the `dtach` process id for session deletion without moving
  direct SSH attachments into a background process group.

## 0.5.0-beta.11 - 2026-04-28

- Added the authenticated `DELETE /api/sessions/{id}` endpoint so Portal and
  Portal Android can kill active Portal Hub sessions.
- Store process-group metadata for new `dtach` sessions so Hub can signal the
  underlying session before removing it from active lists.

## 0.5.0-beta.9 - 2026-04-27

- Hide `script` recorder headers from web session previews so thumbnails start
  at the terminal output instead of capture metadata.

## 0.5.0-beta.8 - 2026-04-27

- Restart the web service during installer updates so it does not keep running
  a deleted binary after reinstalling.
- Resolve Portal Hub child process spawns through the installed binary when the
  current executable path points at a replaced inode.

## 0.5.0-beta.7 - 2026-04-27

- Added Tailscale Serve public URL support for installer-managed web services.
- Added a Portal web-terminal PTY spawn fallback for containerized systemd
  environments where assigning the child controlling TTY fails.

## 0.5.0-beta.6 - 2026-04-27

- Fixed GitHub release packaging after the project rename so the installer can
  download `portal-hub-linux-x86_64.tar.gz`.

## 0.5.0-beta.5 - 2026-04-26

- Replaced live log output-limit termination with a bounded moving replay log
  window so heavy-output sessions keep running.
- Lowered the default replay log retention cap from 64 MiB to 16 MiB.
- Added an internal recorder path that keeps live log compaction active inside
  detached `dtach` sessions.

## 0.5.0-beta.4 - 2026-04-26

- Forward terminal resize notifications through `dtach` attachments so Portal
  Proxy sessions update the remote shell size after the Portal window changes.

## 0.5.0-beta.1 - 2026-04-25

- Added versioned `list --format v1` API.
- Added `version --json` compatibility endpoint.
- Added metadata `schema_version`.
- Added `doctor` health checks.
- Added `prune` for old sessions and ended-session logs.
- Added live log output limit using `script --output-limit`.
- Added optional logging disable mode.
- Added optional target allowlist with exact, wildcard, and IP CIDR patterns.
- Added CLI and SSH lifecycle integration tests.
- Added deployment docs, security policy, examples, release workflow, and CI.
- Added Debian/Ubuntu LXC installer script for release installs and updates.

## 0.2.0

- Prepared the project for public alpha distribution.
- Added initial versioned API, operational commands, retention docs, and CI.

## 0.1.0

- Initial Portal Hub prototype using OpenSSH, `dtach`, and `script`.
- Supported persistent SSH terminal sessions, reconnect replay, active session
  listing, and thumbnails.
