# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## How to answer

- Always answer concisely and in plain English: short sentences, everyday words, the answer first. Leave out filler,
  jargon and long lists unless someone asks for more detail.

## Project Overview

Portal is SSH terminals, hosts, snippets and an encrypted key vault in the browser, from the owner's own server in their
Tailscale network. It is one Rust executable, `portal`, with the web client (a PWA) inside. The web client is the only
client. The Linux app, the Android app and the name "Portal Hub" are retired; see `AGENTS.md` for what that means, for
the development environment and for the release checklist.

## Testing (fast testing)
- After a change, run `fast-test` in the repository folder. It tests only what changed since `main` (commits,
  staged and unstaged edits, new files), and Portal builds and tests on this computer. Only the
  container smoke test goes to The Beast (`scripts/on-beast.sh`): containers here have no internet. `fast-test --dry-run` shows what it would run and why.
- Exit 0 passed, 1 failed, 2 couldn't run (say so; don't run the full suite here instead). When it fails, its output
  ends with the failing step's last lines; the whole log is in `.git/fast-test/`.
- Don't run the full test suite and don't wait for GitHub CI. There is no `fast-test --full` and no nightly run here.
- A failing test runs once more before it counts as failing (fast-test does this itself). Never skip or weaken a test
  to make it pass.
- The real-boundary and container scripts lease their own fixtures; `fast-test` runs one only when that script or the
  image changed, otherwise run them by hand.

## Build Commands

```bash
npm ci --prefix web && npm run build --prefix web   # the web client; without it the server has none
cargo build                                         # target/debug/portal, with the web client inside
cargo test                                          # in `nix develop`: needs dtach and sshd, or tests skip themselves
npm run check --prefix web                          # types, unit tests, production build
npm run mock --prefix web                           # a pretend server for UI work, next to `npm run dev`
python3 -m unittest discover -s deploy/tests        # the installer
```

CI enforces `cargo clippy --all-targets -- -D warnings`, `cargo fmt --all -- --check` and `cargo audit`
(see `.github/workflows/test.yml`).

## Architecture

```
server/
├── build.rs             # Embeds web/dist in the executable
├── contracts/v2/        # JSON Schemas and vault fixtures, used by the tests of server and web client
├── contracts/keeper/    # What the web server and an older `portal keep` say to each other. Read its README first
├── examples/systemd/    # For installing by hand
├── src/
│   ├── main.rs          # Command line, sessions on disk, ssh command lines, output logs, pruning, doctor
│   ├── keeper.rs        # `portal keep`, which holds the terminals while the web server restarts, and its protocol
│   ├── runtime.rs       # Temporary files, generations, safe signalling of session processes
│   ├── web.rs           # Routes, database, sync, terminal WebSocket, host keys, uploads, the server's own pages
│   └── web/
│       ├── browser.rs   # The browser's sign-in: cookie and key, same-origin checks, expiry
│       ├── login.rs     # Who sent a request, what it may do, and when a terminal or event stream must stop
│       ├── lock.rs, clock.rs  # The lock of a browser, confirming with a passkey, time that nobody can set back
│       ├── owner.rs     # Passkeys: setup links, sign-in ceremonies, reset
│       ├── account.rs, names.rs  # Passkeys and browsers in the settings
│       ├── cut_over.rs  # Cleans the data of Portal Hub, once
│       ├── vault_passkeys.rs  # The vault secret as each passkey sealed it
│       ├── activity/, alerts/  # What programs say in their output, and messages to the owner's devices (Web Push)
│       ├── connection.rs    # The SSH connection of a running session, for everything next to its terminal
│       ├── files.rs, sftp.rs, install_key.rs, facts.rs  # Files, a key for a host, what is known about hosts
│       ├── known_hosts.rs, output.rs, pacing.rs  # Host keys, recorded output, flow control
│       └── client.rs    # Serves the web client
└── tests/               # Real processes: sshd, dtach, WebSockets
web/                     # SolidJS and xterm.js. Structure and rules: web/README.md
deploy/                  # Image and installer: deploy/README.md
docs/                    # server.md, api.md, manual-install.md
```

### A connection

1. The web client opens `/api/sessions/terminal` and sends a start request: session ID, target, size and, for a host that
   uses a vault key, the private key that it decrypted in the browser.
2. The server checks the target, asks the browser about an unknown or changed host key, and starts `ssh` inside `dtach`.
   With `PORTAL_KEEPER=required` it asks `portal keep` to start it, so that the session outlives the web server.
3. The key is in a private temporary file while `ssh` signs in with it. `script` records the output.
4. Closing the socket only detaches. The same ID attaches again; `exit` ends the session.

### Sign-in and vault

- One owner, passkeys only. The first one, and the way back in, start from a one-time link that only the server's
  administrator can make. More of them come from the settings, after a passkey that works has confirmed it.
- A browser locks when nobody has used it for a while. `authenticated_login` refuses a locked one, so every endpoint
  has to start with it. What changes the account runs in `login::change`, which looks again inside the transaction.
- A sign-in is a cookie that scripts cannot read plus a key that the page keeps. Neither works alone, and requests must
  come from the server's own origin.
- The passkey's PRF answer opens the vault secret, which opens the entries. All of that happens in the browser. The server
  stores sealed secrets and encrypted entries only.

## Key Patterns

- **Migrations run in `open_db()`**, so the rest of the code only knows the current form. `cut_over.rs` moves the data of
  Portal Hub once. Never change the text that keys are derived from
  (`Portal vault`, `Portal vault secret`), the cookie name or the storage names of the web client: that locks people out.
- **Never rebuild a synced object** in the web client; edit it in place. It can hold fields that this version doesn't know.
- **Secrets** never go to logs, errors, URLs or the database. Terminal output is sensitive too.
- **Fail closed** when it can't be verified who owns a process, a file or a container.
- **A setting that no longer counts stops the server** with a clear message (`refuse_old_settings`), because it can be a
  security setting.

## Technical Details

- **Server**: Rust 2024 edition, MSRV 1.89, axum 0.7, Tokio, rusqlite (bundled SQLite), webauthn-rs, OpenSSH and dtach as
  processes.
- **Web client**: TypeScript, SolidJS 1.9, xterm.js 6 with WebGL, Vite, Vitest.
- **Installer**: Python 3.9 standard library only.

## Release Process

A `v*` tag publishes the container image and the installer. The steps are in `AGENTS.md`, "Release".
