# How the server works

One executable, `portal`, is the whole server. `portal web` serves the web client, signs the owner in, keeps the synced
data and runs the terminals. It listens on HTTP; Tailscale Serve puts private HTTPS in front of it. The build embeds the
web client when `web/dist` exists. Without it the server still builds, passes its tests and says so on `/`.

## Sessions

Every terminal is an `ssh` process inside `dtach`, so it goes on when nobody looks at it. `script` records its output in
a log with a moving window. Opening a session again attaches to the same `dtach`. `exit` in the shell ends it.

Every 20 seconds without a sign of life, `ssh` asks the host whether it is still there. After six questions without an
answer, about two minutes, the session ends and says so. Without this a host that crashed or left the network kept its
terminal open for two hours.

A session keeps its target. Ending one from the web client signals the process only after checking that it is the right
one: the server looks up who listens on the session's socket, verifies the executable and its arguments, and signals
through a pidfd, so a reused process ID is never hit. This needs `/proc` and Linux 5.3 or newer. No root capability is
needed, and when the check fails nothing is signalled.

## Owner setup and sign-in

There is one account, the owner, who signs in with passkeys only. Passkeys belong to the host name of the public HTTPS
address, so the server needs that address, or a `*.localhost` name for development, before an owner can be made.

The first passkey starts from a one-time link that only an administrator of the server can make, and so does the way back
in when every passkey is lost:

```sh
portal owner-setup --username NAME        # a new server: creates the owner
portal owner-setup --mode add             # another passkey, without a browser that is signed in
portal owner-setup --mode reset           # recovery: replaces all passkeys
portal bootstrap-status --json            # {"owner_exists": …, "owner_ready": …}
```

With `--json` it prints `token`, `mode`, `username`, `expires_at` and, when `PORTAL_PUBLIC_URL` is good for passkeys,
`setup_url`. The token has 256 bits, works once and for 30 minutes. The database keeps its SHA-256 hash only, and a new
link replaces an unused one.

- `setup` needs `--username` (2 to 64 letters, digits, `.`, `_`, `-`, `@`) when there is no owner. An owner from an old
  version with passwords gets a first passkey, keeps the account name, and the password hash is erased.
- `add` keeps the passkeys that are there.
- `reset` replaces every passkey and ends every sign-in. Open terminals and event streams disconnect at once; the
  sessions on the server go on.

`/setup` reads the token from the URL fragment, which browsers never send to a server, and removes it from the address
bar. The link is used up in the same transaction that stores the passkey and, on a new server, creates the owner. The
running server sees changes made by the command line without a restart.

Once signed in, the owner adds and removes passkeys in the settings. A passkey that works has to confirm each of these, so
a stolen sign-in is not enough. The last passkey stays, and so does the last one that opens a vault with keys in it.

The settings also list every browser that is signed in, and can sign each of them out. A browser locks when nobody has
used it for a while: after an hour on a phone or tablet, on a computer only when the owner chooses it. A locked browser
gets nothing from the server until a passkey opens it. Its sessions go on. The server keeps the time, so a restart of
Portal opens nothing and locks nobody who is there. After a restart of the computer nobody can tell how long it was, and
browsers that can lock ask for the passkey once. [api.md](api.md#lock) has the details.

## What is stored where

`PORTAL_STATE_DIR` (`/var/lib/portal`) lasts: the database `portal.db`, session details and logs, `ssh/known_hosts` and
the audit log `sync/audit.log`.

`PORTAL_RUN_DIR` is temporary: `sockets/`, `ctl/` and `web-identities/`, where a vault key stays while its session uses
it (mode 0600, in directories with mode 0700). Give it a tmpfs, so that no key reaches the disk. Without the variable it
is `run/` in the state directory. Keep the path short: Unix sockets allow about 100 characters.

A generation ID ties the temporary files to this boot and this container. Sessions of another generation have ended, and
the server cleans up after them when it starts. Replacing the container therefore ends all sessions. A session that is
just being started has five seconds of grace.

The database moves itself to the current form at the start. The first start on the data of Portal Hub also removes what
only its apps used (`server/src/web/cut_over.rs`): [Coming from Portal Hub](manual-install.md#coming-from-portal-hub).

## Operation

`portal doctor --json` checks the tools, the directories, the database, process signalling and that the server does not
run as root. `PORTAL_NETWORK_MODE=sidecar` tells it that Tailscale runs next to the server, so it does not look for it.
With `PORTAL_REQUIRE_BOOTSTRAP=true` it fails until the owner has a passkey. The installer sets both.

On SIGTERM or SIGINT the server takes no new sessions, gives connections five seconds, ends the sessions and removes
temporary keys. Allow at least 15 seconds, and use an init process (`init: true` in Docker) that cleans up orphans.

Old sessions are removed at the start and every hour: ended sessions after 14 days, and output beyond
`PORTAL_MAX_LOG_BYTES`. Stop the server before you copy its files as a backup.
