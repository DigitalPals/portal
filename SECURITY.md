# Security Policy

Portal is designed to run behind Tailscale and should not be exposed to the public
internet.

## Supported Versions

Only the latest `0.x` release receives security fixes while the project is
pre-1.0.

## Reporting Vulnerabilities

Do not open public issues for vulnerabilities. Report privately to the project
maintainer with:

- affected version
- deployment model
- reproduction steps
- expected impact

## Security Notes

- Session logs may contain secrets. Protect `/var/lib/portal`.
- Synced hosts, settings, and snippets are readable by anyone who can read the
  state directory.
- Vault private keys are encrypted in the browser. The server stores the result and never
  the key that opens it.
- In the web client the owner's passkey opens the vault. The server stores the vault's
  unlock key only as each passkey sealed it (WebAuthn PRF), so its database opens nothing. A
  stolen login can delete vault entries and start a new vault once it is empty. It cannot
  replace the unlock key of entries that are there. If it gets there before your first
  sign-in in a browser, your passkey can't open the vault until you start a new one; nothing
  is lost then. Someone who can use one of your passkeys can use every key in the vault.
- The web client keeps the key made from the passkey in the browser until you sign out or
  the browser locks, or until the page next opens after the login ended or locked. A reload
  before that needs no question. Page scripts can use it but not read it. A copy of the
  browser's profile, with a login that still works and is not locked, can open the vault:
  sign out on computers that are not yours.
- When every passkey that opens the vault is lost, or after a passkey reset, the entries are
  unreadable for good. Keep the key files. A passkey that you add in the settings opens the
  vault too, so it is a real spare. One from a setup link (`--mode add`) can only sign in
  until you let it open the vault; the settings and the Vault page say when that is still to
  do.
- Sync and vault operations are written to `/var/lib/portal/sync/audit.log`
  without private key blobs or terminal previews.
- The account, passkeys, sign-ins, synced data and web audit events are
  in `/var/lib/portal/portal.db`. Protect this database like credential data.
- The web client signs in with the same passkey. The login has two halves: a cookie
  that page scripts cannot read, and a key in the page's own storage. Browsers send
  the cookie to other ports of the server's host name too, but it is worth nothing
  without the key. The server stores only hashes of both. Requests with the cookie are
  accepted from the server's own address only, also for reads and the terminal
  WebSocket.
- A page on the server's own address (another path in Tailscale Serve, for example) can
  use both halves. Give Portal a host name of its own.
- A web client login ends 30 days after its last use, 90 days after signing in, by signing
  out in that browser, from another one or everywhere, when the passkey that signed in is
  removed, or by a passkey reset. Its terminals and live updates then disconnect: within
  about a second, or a minute after it expires. Opening the web client and using it count as
  use, not a page that stays open.
- A stolen login, which takes both halves, can do what that browser could, such as using
  terminals, changing synced data and signing browsers out. It cannot make itself permanent:
  adding a passkey, removing one, and a later lock or none need a passkey that confirms it.
  A confirmation is good for five minutes, and only for the login that asked. A copy of that
  same login can use it in those minutes. Sign the browser out in the settings to end every
  copy of its login.
- When a passkey is stolen, remove it in the settings. That ends the logins it made. What it
  confirmed in other browsers no longer counts, and those that can lock are locked again.
- The lock is for a device that somebody else picks up. After the time without use that is
  set for that browser, the server only still says whose it is. Terminals and live updates
  disconnect with the first request after that time, or else within a minute. The page hides
  everything, lets go of the terminals' text, and wipes the vault's unlock key and the key
  made from the passkey. A page that sleeps, on a phone in a pocket, does that as soon as it
  wakes up. A copy of the login is locked too. The sessions go on, and one of your passkeys
  opens it. The server decides: a clock that is set back or a restart opens nothing.
- What the lock does not do:
  - It does nothing before its time. Whoever goes on using an open Portal keeps it open, and
    so does a stolen login that pretends to be used. Sign that browser out from another one.
  - It is as strong as what guards your passkey. Whoever can unlock the phone and use the
    passkeys in it can open Portal as well.
  - It does not clean the device. The addresses of your hosts and the names of open tabs
    stay in the browser's storage. A page that was open keeps the lists of hosts and
    snippets, and a form that is half filled in, out of sight in its memory. Someone with
    the developer tools or full control of the device can find those. A form for a private
    key is closed.
  - It cannot change the picture that a phone took for its app switcher when you left
    Portal.
- A phone or tablet starts with an hour. A computer never locks unless you choose so in the
  settings: let it lock its own screen.
- Disconnecting never ends the terminal session on the server. End the session itself to
  stop what runs in it.
- An update or restart of Portal does not end terminals either. They keep the `ssh` that they
  were started with. After a security update of OpenSSH, end them and open them again. In
  Docker new terminals get it once `update` ran while none was open; `status` tells.
- `portal keep`, which holds the terminals, runs what the web server asks for. Both have
  the same user and see the same files, so it gives an attacker who has one of them nothing
  new. It has no network port and answers no other user.
- To connect with a vault key, the web client decrypts it in the browser and sends
  it to the server for that session, which keeps it in memory-backed storage when
  `PORTAL_RUN_DIR` is a tmpfs, and removes it afterwards.
- Whoever is signed in can read and write files on the hosts of running sessions, with
  the rights of the user of that terminal. That is no more than the terminal itself allows. It
  ends with the session: Portal keeps no way back to the host and no copy of a file.
- An upload gets its name only when it is complete. Nothing is replaced without a question,
  and a replaced file is never open to more people than before. Portal does not follow a link
  that another user of the host put in the place of a file.
- A download link works once, for a minute, and only in the browser that asked for it: it
  needs that browser's cookie, from the server's own address. Someone who gets hold of a link and the
  cookie, but not of the key, can fetch that one file and nothing else. A downloaded file
  can't run as a page of Portal.
- A host can lie about its files. What it says about names and sizes is limited and
  checked, and characters that would hide a part of a name show up as `�`. Portal cannot
  tell whether a file is safe to open.
- The audit log names uploaded and downloaded files and new folders with their path, never
  what is in them.
- The owner signs in with passkeys only. Creating the owner and recovery need a one-time
  setup link from `portal owner-setup`, which only the local service administrator can run;
  SSH access to the server is the recovery path. Links are single use, expire after 30
  minutes and are stored only as hashes. Another passkey needs such a link too, or a browser
  that is signed in and a passkey that confirms it.
- The server asks before it trusts an SSH host key and stores only the key it showed.
  Hosts that an older version accepted keep all the keys stored then. The server asks again
  when one of those changes. A new key replaces the old ones of that host, or it is
  not trusted. `@revoked` and `@cert-authority` lines in `known_hosts` stay as they
  are, and SSH obeys them.
- One device can only push out its own unfinished sign-ins, not those of others. The
  server tells devices apart by the address that Tailscale Serve
  reports. The audit log keeps the latest 1000 failed sign-ins.
- Use a dedicated non-root user.
- Restrict access with Tailscale ACLs.
- Consider `PORTAL_ALLOWED_TARGETS` in shared environments.
- Set a finite `PORTAL_MAX_LOG_BYTES`.
- Passkeys are bound to the server's HTTPS host name and require HTTPS, except for
  localhost development domains such as `portal.localhost`. Renaming the
  server's host or tailnet invalidates its passkeys; use `owner-setup --mode reset`.
  Place Portal behind HTTPS and Tailscale or another private network boundary.
