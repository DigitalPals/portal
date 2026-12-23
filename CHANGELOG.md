# Changelog

Versions before 0.7.0 are of Portal Hub, as the server was called then.

## 0.8.0 - 2026-12-23

- Typing on Android works. A suggestion of the keyboard no longer sends the whole line
  again, no letters get lost, words show while they are typed, and a swipe on the space
  bar moves the cursor in what you just typed.
- The extra keys on a phone fit every screen. More of them are one tap away: Shift+Tab,
  Ctrl+C, Home, End, Page Up and Down, Delete, F1 to F12 and the signs that phone
  keyboards hide.
- A text box for longer texts, with suggestions, corrections and dictation. It goes to
  the terminal in one piece. On a computer: "Write a message" in the session menu.
- Portal shows when a terminal needs you: a program has a question, is done or has failed,
  sends a notification, or a command of 30 seconds or longer has ended. Claude Code, Codex,
  Kimi Code and others say it themselves (OSC 7501); for commands the shell has to mark
  them, as fish does.
- Alerts on your phone and computer, also when Portal is closed. Turn them on per device in
  Settings. They are encrypted, so the push service of your browser can't read them. An
  iPhone needs Portal on its Home Screen.
- Terminals stay open when Portal restarts, crashes or is updated. The update from 0.7.0
  ends them one last time.
  - Docker: terminals have a container of their own. With none open, an update replaces
    everything, so `ssh` and Tailscale get their security updates. `status` tells when
    terminals still use an older version.
  - Installed by hand: add `portal-sessions.service`, see "Coming from 0.7.0" in
    `docs/manual-install.md`.
- Files, both ways: drop or paste files on a terminal to upload them, and browse the
  folders of the host to download. It uses the terminal's own SSH connection, so there is
  no second sign-in. The host needs an SFTP server.
- Ctrl+click (⌘ on a Mac, a tap on a phone) on a path in the terminal opens the folder or
  offers the file.
- Settings shows your passkeys. Add a second one there: it opens your vault too, so losing
  one loses nothing. Adding and removing ask for a passkey that works.
- Settings shows every browser that is signed in, and signs out a lost phone on its own.
- Portal locks when you have been away: after an hour on phones and tablets, on a computer
  when you choose it. Your passkey opens it where you left off, and your sessions keep
  running. Phones and tablets ask for the passkey once after this update.
- Make an SSH key in the browser, save a copy of its file, and put it on a host from the
  vault or from an open terminal. The host then signs in with it.
- The vault keeps passwords too. When a terminal asks for one, a button offers it and one
  tap types it, never by itself. A host can name its password.
- Terminals beside each other, up to four. Drag a tab onto a terminal, press
  `Ctrl+Shift+\`, or use the button in the tab bar. Ctrl+Shift with an arrow goes from one
  to the other.
- A host that crashed or left the network is noticed after about two minutes. Before,
  its terminal could look connected for two hours. A session that ended says why, and one
  that ends while nobody has it open shows as ended at once.
- Ending a session always ends what runs in it. On a server with Debian 12 or Ubuntu 22.04
  or 24.04, installed by hand, the connection and its program could go on unseen.
- Opening a host with a running session offers to continue it.
- The icon of a host and when you last connected are the same in every browser.
- A link to `localhost` in a terminal opens on the host, not on your own computer.
- Light or dark can follow your device.
- Shift+Enter starts a new line in Claude Code, Codex, fish and other programs that
  know it. Ctrl+Z and Ctrl+\ reach the program in the terminal.
- The server never offers its SSH agent to a host any more, and it removes the file with
  your key as soon as the host has accepted it, not only when the terminal closes.

## 0.7.0 - 2026-12-22

Portal is the web client and its server now.

- The Linux app and the Android app are gone, with everything on the server that only they
  used: signing in with OAuth, Android pairing, approving devices for the vault, the first
  sync API, and commands over SSH. Their logins end with the update.
- Portal Hub is called Portal: the executable, the container image
  `ghcr.io/digitalpals/portal`, the settings (`PORTAL_…`), the folders (`/var/lib/portal`,
  `/opt/portal`) and the service. Portal does not start while a setting has its old name.
  How to move a server is in `docs/manual-install.md`, "Coming from Portal Hub".
- New: `portal-installer.py` installs Portal on a server, updates it, makes backups and
  passkey links. The desktop app did this before.
- SSH hosts, snippets, vault keys and passkeys stay. What only the apps used is removed for
  good at the first start: remote desktops and their passwords, port forwards, jump hosts,
  agent forwarding, key files on a computer, and the synced settings. A vault key that the
  desktop app encrypted is locked until you choose its key file, or delete it.
- A key that is encrypted again after a passkey reset stays one key, with the same name.
- Terminals no longer depend on the login shell of the account that runs Portal. With
  `nologin`, as in the container, they only said "This account is currently not available".
- Hosts with fish as their login shell get the icon of their system too.
- The server has a web client: open its address in a browser and sign in with your
  passkey. The browser gets a session cookie, never a token, and a key without which
  the cookie is worth nothing. You can sign out one browser or all of them.
- The web client opens the key vault with the passkey alone, so it needs no desktop
  app. The server stores the vault's unlock key only as the passkey sealed it.
  This needs a passkey with the PRF extension; the common password managers and most
  security keys have it. The setup page warns when a new passkey can't do this.
- You can remove the vault in the web client and start a new one.
- Signing out, expiry and a passkey reset disconnect the terminals and event streams
  that were opened with that login. The sessions on the server go on.
- The server stores only the SSH host key that you were shown. Before, it stored all keys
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
  cannot fill the server's memory with command output, 16 MiB of input can wait for a
  program that does not read, unfinished sign-ins are shared out per device,
  failed sign-ins no longer pile up in the database, only a page on the server's own port can ask for its passkey, and no site can show the
  server's pages in a frame.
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
- Added `portal owner-setup --mode setup|add|reset`: one-time, single-use
  setup links (30 minutes, stored as hashes) for creating the owner, adding a
  passkey and recovery over SSH. `/setup` creates the passkey.
- `bootstrap-status` and `doctor` report `owner_ready`.
- An owner from a version with passwords enrolls a passkey through `setup`; its
  password hash is erased.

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
