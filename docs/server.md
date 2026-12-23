# How the server works

One executable, `portal`, is the whole server. `portal web` serves the web client, signs the owner in, keeps the synced
data and opens the terminals. It listens on HTTP; Tailscale Serve puts private HTTPS in front of it. A second process,
`portal keep`, keeps the terminals open while `portal web` restarts. The build embeds the web client when `web/dist`
exists. Without it the server still builds, passes its tests and says so on `/`.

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

### `portal keep`

A process ends with the service or the container that it runs in. So the terminals that `portal web` starts itself end
when it stops. That is how it works without further settings, and it is good enough for development.

With `PORTAL_KEEPER=required` another process starts and ends the terminals: `portal keep`, in a service or container of
its own. Then `portal web` can restart, crash or make way for a new version, and open browsers return to the same
shells. The installer and the example services set this up.

- The web server works out what has to run and asks the keeper for it, over `keeper.sock` in the runtime directory. Then
  it attaches to the terminal by itself. A terminal that runs needs neither of the two.
- The keeper has no port, no database and no settings but its two directories, `PORTAL_STATE_DIR` and `PORTAL_RUN_DIR`.
  They must be the web server's. It listens to its own user only.
- Without a keeper the server opens no new terminal. It says so in the terminal, in its log, in `portal doctor` and as
  `terminals` in `/api/info`. It never starts one by itself then, because its next restart would end it.
- Nothing runs before the web server has attached, so that no output gets lost. A terminal that nobody opens within a
  minute does not start at all.
- On SIGTERM the keeper ends its terminals. On SIGHUP it goes on as the version that is on the disk by then, and they
  stay open.
- An update can leave the keeper as it is, for weeks. So a new web server has to get along with an old one, and what
  they say to each other has a version: [`server/contracts/keeper`](../server/contracts/keeper/README.md). A keeper that
  doesn't fit is turned down with a message that says what to do. `portal keep --check` tells whether one is running,
  and its version.

## Alerts

The server follows the recorded output of every running session, also when no browser is open. It reads what programs say
about themselves, what they send as notifications, the bell and the marks that shells put around commands, and nothing
else. Browsers see the result in their lists, and devices that asked for it get an alert through the push service of their
browser. For that the server needs to reach these names over HTTPS, and the certificates of the package `ca-certificates`:
`fcm.googleapis.com`, `updates.push.services.mozilla.com`, `*.push.apple.com` and `*.notify.windows.com`. Alerts wait up
to 45 minutes when it can't, and nothing else waits for them. With `PORTAL_LOGGING_MODE=disabled` there is no output to
follow, so there are no alerts. After a restart the server reads the logs again: what programs were doing comes back, but
nothing that happened before the restart or during it alerts.

Alerts about long commands need a shell that marks where a command begins and ends (OSC 133). fish does that by itself.
For bash 4.4 or newer, add this to `~/.bashrc` on the host:

```bash
PS0='\e]133;C\a'
PROMPT_COMMAND='portal_end=$?; printf "\e]133;D;%s\a\e]133;A\a" "$portal_end"; (exit "$portal_end")'"${PROMPT_COMMAND:+; $PROMPT_COMMAND}"
```

And for zsh, to `~/.zshrc`:

```zsh
autoload -Uz add-zsh-hook
portal_begin() { printf '\e]133;C\a' }
portal_end() { printf '\e]133;D;%s\a\e]133;A\a' $? }
add-zsh-hook preexec portal_begin
add-zsh-hook precmd portal_end
```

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

`PORTAL_RUN_DIR` is temporary: `sockets/`, `ctl/` and `web-identities/`, where a vault key stays while `ssh` signs in
with it (mode 0600, in directories with mode 0700). Give it a tmpfs, so that no key reaches the disk. Without the
variable it is `run/` in the state directory. Keep the path short: Unix sockets allow about 100 characters.

A key goes as soon as the host has accepted it, and otherwise when its terminal closes in the browser. When the web
server stops while `ssh` still has to read one, the keeper removes it, seconds after the sign-in and five minutes after
it was written at the latest. A pasted image goes over the connection of its terminal. On a host that takes one command
per connection it signs in for itself, and then its key is there while that lasts.

A generation ID ties the temporary files to this boot and to the container that the terminals run in: the keeper's, or
without one the server's own. Sessions of another generation have ended, and the server cleans up after them when it
starts. Replacing that container therefore ends all sessions. A session that is just being started has five seconds of
grace.

The database moves itself to the current form at the start. The first start on the data of Portal Hub also removes what
only its apps used (`server/src/web/cut_over.rs`): [Coming from Portal Hub](manual-install.md#coming-from-portal-hub).

## Operation

`portal doctor --json` checks the tools, the directories, the database, process signalling and that the server does not
run as root. `PORTAL_NETWORK_MODE=sidecar` tells it that Tailscale runs next to the server, so it does not look for it.
With `PORTAL_REQUIRE_BOOTSTRAP=true` it fails until the owner has a passkey. With `PORTAL_KEEPER=required` it looks for
`portal keep` and tells when that has another version. The installer sets all three.

On SIGTERM or SIGINT the server takes no new sessions, gives connections five seconds and removes temporary keys.
Without a keeper it also ends the sessions; else the keeper does that when it stops itself. Allow each of them at least
15 seconds, and use an init process (`init: true` in Docker) that cleans up orphans.

Old sessions are removed at the start and every hour: ended sessions after 14 days, and output beyond
`PORTAL_MAX_LOG_BYTES`. When the whole computer stopped without a warning, nobody knows when a session ended. Then the 14
days count from its last output, or from when somebody last opened it. Stop the server before you copy its files as a
backup.
