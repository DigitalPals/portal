<div align="center">

<img src="assets/logo.png" alt="portal" width="75%" />

# Portal

**Your SSH terminals, hosts and keys in the browser, from your own server**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

![The Hosts page of Portal](docs/images/hosts.png)

</div>

---

Portal runs on a small server in your [Tailscale](https://tailscale.com) network. Open its address on any device,
sign in with your passkey, and your terminals are there. Close the laptop, walk away, and go on where you were on your
phone: the shells keep running on the server.

## What it does

- **Terminals that stay.** Sessions run on the server. Closing a tab, losing Wi-Fi or changing device only detaches, and
  an update of Portal does not end them either.
- **Alerts when a terminal needs you.** Claude Code has a question, or another program is done: Portal shows it, and tells
  your phone when you turn that on.
- **Good on a phone.** The keys that a phone keyboard lacks, and a text box to write or dictate a whole message.
- **Files, both ways.** Drop files on a terminal to upload them. Click a file, or Ctrl+click its path in the terminal, to
  download it.
- **An encrypted vault for keys and passwords.** Make a key in the browser and put it on a host, or let one tap type a
  password. Your browser encrypts them; the server can't read them.
- **Passkeys only.** Nothing to install. Your passkey opens your vault too, and a second one in Settings is your spare.
- **Locks when you are away.** A phone asks for your passkey again after an hour. Settings lists every signed-in browser
  and signs out a lost one.
- **Hosts, groups, tags and snippets**, the same in every browser.
- **An app when you want one.** Install it from the browser menu for a window or an icon of its own.
- **Terminals side by side, search, clickable links, image paste, six themes and full keyboard control.**

Portal does SSH terminals and the files on those hosts. It has no remote desktop (VNC), port forwarding or jump hosts.

## Install

You need a Linux server (amd64 or arm64, systemd, kernel 5.3 or newer) with Python 3.9 or newer, a Tailscale account,
and sudo. 1 vCPU, 1 GB of memory and 10 GB of disk are enough for one person.

```bash
curl -fLO https://github.com/DigitalPals/portal/releases/latest/download/portal-installer.py
sudo python3 portal-installer.py install
```

The installer runs Portal in Docker, and offers to install Docker when it is missing. It gives Portal its own name in
your tailnet, turns on private HTTPS and prints the links that you have to open: to sign in to Tailscale, and to create
your passkey. When you stop it halfway, run the same command again.

Only your tailnet reaches Portal. It publishes no port on the server and is never on the public internet.

Automatic Docker installation works on Debian 12 and 13, Ubuntu 22.04, 24.04 and 26.04, Fedora 42 to 44, and RHEL,
Rocky, AlmaLinux or CentOS Stream 9 and 10. Elsewhere, install Docker with Compose 2.20 or newer first.

Rather no Docker? See [installing by hand](docs/manual-install.md).

## Look after it

| Command | What it does |
| --- | --- |
| `sudo python3 portal-installer.py status` | Checks whether everything works |
| `… update` | Installs the version of the installer. Download the new installer first |
| `… passkey --add` | Makes a link for another passkey |
| `… passkey --reset` | Makes a link that replaces all your passkeys, when you lost yours |
| `… backup` | Makes a backup. It holds your vault: keep it private |
| `… logs` | Shows the latest messages |
| `… uninstall` | Removes Portal and keeps its data, unless you add `--delete-data` |

Updates and backups stop Portal for a moment. Terminals stay open, and browsers return to them by themselves. When an
update has to close them, the installer asks first.

**Keep your key files, know your passwords, and add a second passkey in Settings.** Only your passkeys open the vault, and
nobody can recover what is in it without them.

## Coming from Portal Hub or the apps

Portal used to be a Linux app and an Android app, with a server called Portal Hub. Since version 0.7 the web client is
the only client, the server is called Portal, and the apps no longer connect to it.

To move a Portal Hub server, follow [Coming from Portal Hub](docs/manual-install.md#coming-from-portal-hub). It says what
moves along and what goes. The last version of the apps is [v0.6.19](https://github.com/DigitalPals/portal/releases/tag/v0.6.19). They get no
more updates.

## Develop

| Folder | What |
| --- | --- |
| [`server/`](server/) | The server, in Rust. It holds the web client inside its executable |
| [`web/`](web/README.md) | The web client, in TypeScript with SolidJS and xterm.js |
| [`deploy/`](deploy/README.md) | The container image and the installer |
| [`docs/`](docs/) | [How the server works](docs/server.md), [API](docs/api.md), [installing by hand](docs/manual-install.md) |

```bash
npm ci --prefix web && npm run build --prefix web   # the web client, which the next line embeds
cargo build
PORTAL_STATE_DIR=/tmp/portal target/debug/portal owner-setup --username you   # prints a setup token
PORTAL_STATE_DIR=/tmp/portal target/debug/portal web --bind 127.0.0.1:8080    # http://portal.localhost:8080
```

To work on the web client only, `npm run mock` and `npm run dev` in `web/` need no server.
[CONTRIBUTING.md](CONTRIBUTING.md) lists the checks. Report security problems as [SECURITY.md](SECURITY.md) says.

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
