# Contributing

Portal is pre-1.0. Keep changes conservative and operationally explicit.

Before opening a pull request:

```sh
npm ci --prefix web && npm run check --prefix web
cargo fmt --all -- --check
cargo clippy --all-targets -- -D warnings
cargo test
python3 -m unittest discover -s deploy/tests
```

The server's tests need `dtach`, OpenSSH with `sshd`, and util-linux; `nix develop` has them.

Guidelines:

- Add tests for command parsing, JSON output, state handling and log behaviour.
- Document what users notice in `CHANGELOG.md`.
- Treat session logs, private keys and sign-in as security-sensitive areas.
- Data that older versions of Portal wrote must be moved when its form changes.
