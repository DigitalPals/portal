# Installing Portal by hand

The [installer](../README.md#install) is the easy way. This page is for a server without Docker, or for one that you
manage yourself. It targets Debian or Ubuntu; an LXC container works too.

## Packages

```sh
sudo apt update
sudo apt install -y openssh-client dtach util-linux
```

Install Tailscale from its [Linux packages](https://tailscale.com/download/linux) and run `sudo tailscale up`. Turn on
MagicDNS and HTTPS certificates for the tailnet in the Tailscale admin console: passkeys need the HTTPS name. Use
Tailscale ACLs to decide who can reach the server. Without `/dev/net/tun`, allow that device in the LXC configuration
or run Tailscale in userspace networking mode.

## User, build and install

```sh
sudo useradd --system --home-dir /var/lib/portal --shell /usr/sbin/nologin portal
sudo install -d -o portal -g portal -m 0700 /var/lib/portal
```

Build from the root of this repository. The first line builds the web client and needs Node.js 22.12 or newer:

```sh
npm ci --prefix web && npm run build --prefix web
cargo build --locked --release
sudo install -m 0755 target/release/portal /usr/local/bin/portal
sudo -u portal portal doctor
```

`doctor` checks the dependencies, the permissions of the state directory and that Portal does not run as root.

## Services

Copy the files in `server/examples/systemd/` to `/etc/systemd/system/`. Set `PORTAL_PUBLIC_URL` in `portal.service` to
the HTTPS address of this server, and start it:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now portal.service portal-prune.timer
sudo tailscale serve --bg http://127.0.0.1:8080
```

`portal.service` also starts `portal-sessions.service`. The terminals run in that one, so you can restart
`portal.service` at any time and they stay open. Stopping or restarting `portal-sessions.service` ends them.

Portal listens on loopback only, and Tailscale Serve puts private HTTPS in front of it. Never use Tailscale Funnel.

Give Portal a host name that no other web service uses, also not on another port or path. Browsers send Portal's
cookie to every port of the name, and a page on another path of the same address can do whatever Portal's own page can.

## Your passkey

Make a one-time link, which is valid for 30 minutes, and open it in your browser:

```sh
sudo -u portal env PORTAL_PUBLIC_URL=https://portal.example.ts.net portal owner-setup --username your-name
```

Save the passkey in a password manager that syncs (Google Password Manager, iCloud Keychain, 1Password, Bitwarden) or
on a security key, so that it works on all your devices. Later, `--mode add` adds another passkey and `--mode reset`
replaces all of them when you lose yours. Access to the server is the way back in.

Then open the address in your browser and sign in.

## Updating

Build the new version as above. Then put it in place and tell both services, in this order:

```sh
sudo install -m 0755 target/release/portal /usr/local/bin/portal
sudo systemctl restart portal
sudo systemctl reload portal-sessions
```

The terminals stay open, and browsers return to them by themselves. A terminal keeps the `ssh` that it was started with,
so after a security update of OpenSSH, end your terminals and open them again.

Use `install`, as above, and not `cp`: that can't replace a program that is running. When the new program can't run on
this server, for example because it was built on a newer system, `portal` does not come up again. Your terminals stay
open: put the old program back and restart `portal`.

Without the `reload` everything works too, but `portal-sessions` keeps running the old version. `portal doctor` tells
when that is so:

```sh
sudo -u portal env PORTAL_KEEPER=required portal doctor
```

## Coming from 0.7.0

In 0.7.0 the terminals ran in `portal.service` itself, and every restart ended them. Now they get a service of their
own. They end one last time, in step 4. As root without `sudo`, for example in a Proxmox container, leave `sudo` out and
write `runuser -u portal --` instead of `sudo -u portal`.

1. Build the new version and put it in place. The old one goes on until step 4:

   ```sh
   sudo install -m 0755 target/release/portal /usr/local/bin/portal
   sudo cp server/examples/systemd/portal-sessions.service /etc/systemd/system/
   ```

2. See what your service sets:

   ```sh
   systemctl cat portal.service | grep -E '^(User|Group|RuntimeDirectory)|PORTAL_(STATE|RUN)_DIR'
   ```

   Both services need the same user and the same `PORTAL_STATE_DIR` and `PORTAL_RUN_DIR`. The new file has the user
   `portal`, `PORTAL_STATE_DIR=/var/lib/portal` and no `PORTAL_RUN_DIR`. Change it when yours are different. A line with
   `RuntimeDirectory` has to move to the new file, because systemd removes that folder when its service stops.

3. Tell `portal.service` about the other one. This small file adds three things and leaves your own settings alone:

   ```sh
   sudo install -D -m 0644 server/examples/systemd/from-0.7.0/sessions.conf \
     /etc/systemd/system/portal.service.d/sessions.conf
   ```

4. Restart. This ends the terminals that are open:

   ```sh
   sudo systemctl daemon-reload
   sudo systemctl restart portal
   ```

5. Check it. `doctor` has to say `[ok] keeper`:

   ```sh
   systemctl is-active portal-sessions portal
   sudo -u portal env PORTAL_STATE_DIR=/var/lib/portal PORTAL_KEEPER=required portal doctor
   ```

   Then open a terminal, run `sudo systemctl restart portal`, and see it come back.

From now on, update as described [above](#updating). To go back to how it was, remove `sessions.conf` and run these. They
end the terminals that are open:

```sh
sudo systemctl daemon-reload
sudo systemctl stop portal-sessions
sudo systemctl restart portal
```

## Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `PORTAL_STATE_DIR` | `/var/lib/portal` | Where the database, sessions, output and known hosts live |
| `PORTAL_RUN_DIR` | `run/` in the state directory | Sockets and temporary keys. Use a tmpfs to keep keys off the disk |
| `PORTAL_PUBLIC_URL` | none | The HTTPS address. Passkeys belong to its host name |
| `PORTAL_KEEPER` | none | `required`: terminals belong to `portal-sessions.service` and stay open when `portal.service` stops |
| `PORTAL_MAX_LOG_BYTES` | `16777216` | How much output each session keeps. `0` keeps everything |
| `PORTAL_LOGGING_MODE` | `full` | `disabled` stores no terminal output, so there are no previews and no history |
| `PORTAL_ALLOWED_TARGETS` | everything | The only hosts Portal may connect to: `*.internal,192.0.2.0/24` |

`portal-sessions.service` only needs the first two, and they have to be the same there. The others are for
`portal.service`.

The server removes old sessions at its start and every hour. By hand:

```sh
sudo -u portal portal prune --dry-run
sudo -u portal portal prune --ended-older-than-days 14 --max-log-bytes 16777216
```

## Coming from Portal Hub

Portal Hub is now called Portal, and so are its files and settings. **Keep the server's address**, because passkeys
belong to it. Open terminals close.

Your SSH hosts, groups, snippets, vault keys and passkeys move along. What only the desktop and Android apps used is
removed for good at the first start: remote desktops (VNC) with their passwords, port forwards, jump hosts, agent
forwarding, key files on a computer, and the theme and text size of the desktop app. Hosts that used a key file or an
agent now use your default key.

A vault key that the desktop app encrypted is marked *Needs its key file* in the vault. Choose its key file once, or delete it.

1. Stop the old service and make a copy of its data. The names can differ on your server:

   ```sh
   sudo systemctl disable --now portal-hub-web.service portal-hub-prune.timer
   sudo cp -a /var/lib/portal-hub /root/portal-hub-backup
   ```

2. Make the `portal` user and build and install Portal, as above, but skip the lines with `install -d` and `doctor`.
3. Move the data:

   ```sh
   sudo mv /var/lib/portal-hub /var/lib/portal
   sudo chown -R portal:portal /var/lib/portal
   ```

4. Install the new services, as above, and take your settings over. `PORTAL_HUB_…` is now `PORTAL_…`. Portal does not
   start while a setting still has its old name. `PORTAL_HUB_SSH_PORT` is gone.
5. Did you sign in with a password before? Then make a passkey, as above. Your account keeps its name.
6. Remove what is left: `/usr/local/bin/portal-hub`, the old service files, the `portal-hub` user, and its lines in
   `authorized_keys` and `sshd_config`. Portal needs no SSH access to its own server any more.

When something goes wrong,
put the copy back and start the old service again.

### An installation in `/opt/portal-hub`

Development builds of the desktop app could install Portal Hub in Docker. No release did. The new installer leaves such
an installation alone and asks you to move it first. In these commands, `OLD` is the ID of the old installation, which
is the name of its folder:

```sh
sudo docker compose --project-name portal-hub-OLD down
sudo mv /opt/portal-hub /root/portal-hub-old
sudo python3 portal-installer.py install     # stop it with Ctrl+C at the Tailscale link
```

`NEW` is the ID of the new installation, the folder in `/opt/portal`. Give it the old data and the old place in your
tailnet, and go on:

```sh
sudo docker compose --project-name portal-NEW stop
sudo cp -a /root/portal-hub-old/OLD/hub-data/. /opt/portal/NEW/data/
sudo cp -a /root/portal-hub-old/OLD/tailscale-state/. /opt/portal/NEW/tailscale-state/
sudo python3 portal-installer.py install
```
