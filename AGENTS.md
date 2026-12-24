# Agent Notes

## How to answer

- Always answer concisely and in plain English: short sentences, everyday words, the answer first. Leave out filler,
  jargon and long lists unless someone asks for more detail.

## What Portal is

Portal is SSH terminals, hosts, snippets and an encrypted key vault in the browser, from the owner's own server in their
Tailscale network.

- `server/`: the server, in Rust. One executable, `portal`, with the web client inside.
- `web/`: the web client, a PWA. It is the only client. Read `web/README.md` before changing it.
- `deploy/`: the container image and the installer, `portal_installer.py`. Read `deploy/README.md` before changing it.
- `docs/`: how the server works, the API, and installing by hand.

The Linux app, the Android app (`DigitalPals/portal-android`) and the name "Portal Hub" (`DigitalPals/portal-hub`) are
retired since December 2026. Everything is called Portal and lives in this repository. Don't bring them back, and don't
write "Hub" in code, texts or docs. It only stays where old data or old installations are meant: `hub.db`, `PORTAL_HUB_`,
`/var/lib/portal-hub` and `/opt/portal-hub`.

There is no support for the desktop or Android app, also not for what they stored. `server/src/web/cut_over.rs` cleans the
data of Portal Hub once, at the first start. Everything after that can rely on it, so nothing else handles old data.

## Development Environment

- Run commands from the repository root. Build and test on the local machine; do not use a remote builder.
- Rust comes from rustup (`rust-toolchain.toml`), or from `nix develop`. `direnv` picks one.
- Do not install missing build tools globally; add them to `flake.nix`. The flake has development tools only.
- The server embeds `web/dist`. Build the web client first when you want it in a local server:
  `npm ci --prefix web && npm run build --prefix web`. Without it the server builds and passes its tests, but `/` says
  that it has no web client, and every Cargo command compiles the server again.
- The server's runtime tests need `dtach`, OpenSSH with `sshd`, and util-linux. The dev shell has them; without them these
  tests skip themselves. If Nix experimental features are disabled, use
  `nix --extra-experimental-features 'nix-command flakes' develop`.
- Passkey pages in a real browser: `cargo build && node scripts/test-passkeys.mjs target/debug/portal` (Node 22+,
  Chromium or `CHROME=/path/to/chrome`).
- The web client in a real browser, after building both: in the dev shell, `node scripts/test-web-client.mjs
  target/debug/portal`. About 20 seconds against a local server and sshd. `SHOTS=folder` saves screenshots.
  `scripts/test-terminal.mjs` does the same for the terminal itself: split view, keys and a phone keyboard. New checks can
  start from `scripts/fixture.mjs`, which gives them a server, a host and a signed-in browser.
- The same way: `scripts/test-account.mjs` for passkeys, signed-in browsers and the lock, `scripts/test-vault.mjs` for keys
  and passwords, `scripts/test-alerts.mjs` for alerts, `scripts/test-typing.mjs` for the keyboards of Android phones.
- The container tests are in `deploy/README.md`. They lease their own fixtures and never join a tailnet. Anything that
  builds the image runs through `scripts/on-beast.sh`: The Dragon's firewall gives containers no internet.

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

## Human Testing Before Release

- The staging server is the LXC at `root@10.10.0.13`. Before a release that changes sign-in, the vault, terminals, sync or
  the installer, test it there after the automated checks pass.
- It is for validation, not for source changes that are nowhere else.
- Run remote shell snippets with `bash -lc`; the default shell may be `fish`. Don't assume `rsync` exists: send tracked
  files with `git ls-files -z | tar --null -T - -czf - | ssh root@10.10.0.13 'bash -lc "mkdir -p /root/Code/portal && tar
  -xzf - -C /root/Code/portal"'`. `web/dist` is not tracked: build it here and copy it along before building there.
- Run `portal doctor` as the user that runs Portal, not as root: `runuser -u portal -- /usr/local/bin/portal doctor`.
  `portal version` shows the version; `--version` is not supported.

## Release

The full Tests don't run on a push. A `v*` tag that matches the version makes a release: the full Tests run on that
commit, then the workflow publishes
`ghcr.io/digitalpals/portal:<version>` for amd64 and arm64 with provenance, and a GitHub release with
`portal-installer.py`, `portal-release.json` and `SHA256SUMS`. There are no other releases.

1. Check `gh auth status`. If it is broken, say so at once: logs and reruns are not available then.
2. Set the version in `server/Cargo.toml`, `ARG PORTAL_VERSION` in `deploy/Dockerfile` and `DEFAULT_IMAGE` in
   `deploy/portal_installer.py`. A test fails when they differ. Update `Cargo.lock` with `cargo check`, and put the
   version and date in `CHANGELOG.md`.
3. Before pushing, run `fast-test`, `cargo fmt --all -- --check` and `cargo audit`. CI fails on all of these.
4. Do the human test above when it applies.
5. Commit only intentional files, push to `main` once, and tag: `git tag -a vX.Y.Z -m "Release vX.Y.Z"`.
6. Follow the jobs by name. `Image (amd64)` and `Image (arm64)` in the Tests each build and test the image on a machine
   of that platform; `Publish image` publishes those same images and builds nothing.
   If the release fails before a GitHub release exists, fix `main`, move the tag to the fixed commit and run it again.

A new package on ghcr.io starts private. After the first release under the name `portal`, make it public in the package
settings, or nobody can install it.

Treat deprecation warnings of GitHub Actions in the release workflow as blockers while you prepare a release.
