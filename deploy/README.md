# Image and installer

- `Dockerfile` builds the image: the web client with Node, the server with Rust, and a small Debian with OpenSSH,
  dtach, tmux, `script` and curl.
- `portal_installer.py` is one file for Python 3.9 or newer, without packages. A release ships it as
  `portal-installer.py`. People use it as the [README](../README.md#install) says.
- `compose.template.yaml` shows what the installer gives to Docker Compose, for review. The tests keep it equal to
  `compose_spec()`; don't use it by hand.

Server, image and installer have one version. The installer of a release installs the image of that release,
`ghcr.io/digitalpals/portal:<version>`.

## Try an unreleased version

The image of a version that is not released exists nowhere, so build it and hand it over. On The
Dragon this needs `docker build --network=host`.

```sh
VERSION=$(cargo pkgid -p portal | cut -d@ -f2)
docker build -f deploy/Dockerfile --build-arg PORTAL_VERSION=$VERSION -t ghcr.io/digitalpals/portal:$VERSION .
docker save -o portal-$VERSION.tar ghcr.io/digitalpals/portal:$VERSION
# on the server:
sudo python3 portal_installer.py install --image-archive portal-$VERSION.tar
```

The archive must come from `docker save`, uncompressed, with this one image and tag.

## What it installs

Three containers in one Compose project, `portal-<ID>`, and one folder, `/opt/portal/<ID>` (root only, mode 0700):

| In the folder | Owner | What |
| --- | --- | --- |
| `data/` | 10001 | The database with the encrypted vault, sessions and their output, known hosts |
| `tailscale-state/` | root | The identity of this server in the tailnet |
| `serve/` | root | What Tailscale Serve publishes |
| `backups/` | root | Backups, mode 0600 |
| `deployment.json`, `compose.yaml` | root | What is installed. It also proves that the containers are ours |

- **Portal** (`portal`) runs as user 10001 without capabilities, on a read-only file system. It shares only the network
  of the Tailscale container, listens on `127.0.0.1:8080` in there, and sees neither the Docker socket nor anything of
  Tailscale.
- **The terminals** (`sessions`) run in a container of their own, from the same image and with the same limits. It runs
  [`portal keep`](../docs/server.md#portal-keep), so that Portal can be replaced while terminals stay open.
- These two share `data/` and the volume `portal-<ID>_run`, a tmpfs for keys and sockets. Docker mounts it when the
  first of them starts, and it is gone when both have stopped.
- **Tailscale** is the official image, pinned to a version and a digest. It gets `/dev/net/tun`, `NET_ADMIN` and
  `NET_RAW` (its firewall needs raw sockets). It publishes Portal with private HTTPS and never with Funnel. No port of
  the server is opened.
- Without a usable `/dev/net/tun`, as in many LXC containers, a new installation runs Tailscale in userspace mode, with
  no device or capability at all. That choice stays. Portal then reaches SSH hosts over the server's normal network
  only, not over the tailnet. Docker in LXC also needs nesting on its host.

## How it works

The class `Installer` talks to the person; `Manager` does the work, one action at a time. Every action first reads the
record and compares the labels on the real containers, networks and volume with it. Something with our name that is not
ours is never stopped or removed. Files are only used when no part of their path is a link or writable by others.

**Images** need an exact version or a digest; `latest` is refused. Compose gets the content ID, so a tag that moves
changes nothing. An image must say its version and `io.portal.api-version=2` and `io.portal.deployment-protocol=1`. In
`io.portal.keeper-protocols` it says which versions of `portal keep` it can work with. The last one is its own.
Older versions than the installed one are refused, to protect the data. Images are never removed.

**Archives** are copied first, checked against the hash of the file that was named, and rewritten with only the
manifest, configuration and layers of the one image before Docker sees them.

**Setup** goes through `awaiting_login`, `awaiting_approval`, `awaiting_https`, `awaiting_owner` and `ready`. The
passkey comes last because it belongs to the HTTPS name. An unclaimed Portal in the tailnet is safe: only the server's
administrator can make the link that creates the owner. `ready` means that a real HTTPS request to the Tailscale address
gave the right answer. Links to Tailscale are only shown when they go to `login.tailscale.com` or
`console.tailscale.com`.

**Terminals stay open** as long as `sessions` and `tailscale` keep running. So whenever these two are what they should
be, only `portal` is stopped or replaced: for an update, a backup, another address, or when it was gone. Compose does
that with `up --no-deps portal`. Replacing or stopping one of the other two ends the terminals. Everything that does it
counts them first, and again after a long download, and needs consent when there are any or when it can't tell. The
containers share the network of `tailscale`, so when that is replaced, all are. A restart of Docker itself or of the
server ends them too.

**An update** makes a snapshot (`pre-update-…`) while Portal stands still, and starts the new version while HTTPS is
still closed. When it does not come up, the old image and data return. From the moment HTTPS opens again, the new
version stays, since browsers may have saved something. What it replaces depends:

- No terminal is open: everything, also when only `sessions` or `tailscale` is behind. `ssh` and Tailscale get their
  security updates that way.
- Terminals are open, Tailscale has the same image and settings, and the new version knows the protocol of the `portal
  keep` that runs: only `portal`. The label `io.portal.settings` on a container tells what it was made from. `status`
  then says that terminals still use the older version, and the next `update` or `install` without open terminals brings
  it up to date.
- Terminals are open and one of these is different: everything, after a question.

When terminals stay open, their container has `data/` mounted and writes its logs there. So HTTPS is closed and checked
before the new version starts, the snapshot copes with files that change, and the way back restores everything in
`data/` in place, except the logs that are there.

**Version 0.7.0** had two containers, with the terminals in `portal`. The installer still knows that layout. It stays
until the first update, which ends the terminals once more, after a question. When that update fails, it comes back.

**Interrupted work** is written down in the record. The next command finishes or undoes it; running `install` again is
always a good first try. An interrupted uninstall goes on with `uninstall` only.

**Backups** hold the vault and the Tailscale identity. Keep them private, and never let two servers run with the same
identity. They are never deleted by themselves. Backup, restore and deleting data refuse links and anything mounted
inside the folder. To restore one, stop all containers, put `data/` and `tailscale-state/` back and run `install`.

**Docker** comes from the distribution when its version is new enough, and else from Docker's own repository:

| System | Source |
| --- | --- |
| Debian 13, Ubuntu 24.04 and 26.04 | Distribution |
| Debian 12, Ubuntu 22.04 | Docker, apt |
| Fedora 42 to 44; RHEL, Rocky, AlmaLinux, CentOS Stream 9 and 10 | Docker, dnf |

apt sees only those sources, with signatures required. Docker's keys are inside the installer (deb
`9DC8 5822 9FC7 DD38 854A E2D8 8D81 803C 0EBF CD88`, rpm `060A 61C5 1B55 8A7F 742B 77AA C52F EB6B 621E 9F35`), and the
tests compute both fingerprints again. A package that is in the way is never removed.

**Output** of commands is limited and cleaned of secrets before it is shown. Setup tokens are printed once and never
written down.

## The pinned Tailscale image

`tailscale/tailscale:v1.104.4`, digest `sha256:ed6480b33c6eb67c9cbd203ed42b9fb57e361986725b6856def71b7a3d9e276c`,
checked on 6 November 2026 against the GitHub release and Docker Hub. v1.104.5 had no image on Docker Hub that day.

## Tests

```sh
python3 -m unittest discover -s deploy/tests          # no root, Docker or tailnet needed
scripts/on-beast.sh "Portal container test" python3 scripts/test-container.py portal:dev --build
                                                      # the real image restarts, and keeps its data and terminals
python3 scripts/test-sidecar.py portal:dev            # the real Tailscale image, without a login
python3 scripts/test-mounts.py                        # real mounts are refused
python3 scripts/test-image-import.py IMAGE            # a real docker save goes through the importer
sudo python3 scripts/test-installer.py IMAGE          # a real installation, up to the Tailscale link, with a terminal
                                                      # that stays open during an update
```

The last one changes the machine it runs on, so it only runs on a GitHub runner. The others use a lease of
`agent-resource`, or a GitHub runner. The container test runs on The Beast, because building the image needs the
internet and The Dragon's firewall gives containers none. None of them joins a tailnet: signing in, HTTPS
certificates and access from another device need a person.
