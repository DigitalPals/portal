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
- Vault private keys and passwords are encrypted in the browser. The server stores the result and
  never the key that opens it. It can see the names of passwords and when they changed.
- In the web client the owner's passkey opens the vault. The server stores the vault's
  unlock key only as each passkey sealed it (WebAuthn PRF), so its database opens nothing. A
  stolen login can delete vault entries and start a new vault once it is empty. It cannot
  replace the unlock key of entries that are there. If it gets there before your first
  sign-in in a browser, your passkey can't open the vault until you start a new one; nothing
  is lost then. Someone who can use one of your passkeys can use everything in the vault.
- The web client keeps the key made from the passkey in the browser until you sign out or
  the browser locks, or until the page next opens after the login ended or locked. A reload
  before that needs no question. Page scripts can use it but not read it. A copy of the
  browser's profile, with a login that still works and is not locked, can open the vault:
  sign out on computers that are not yours.
- When every passkey that opens the vault is lost, or after a passkey reset, the entries are
  unreadable for good. Keep the key files and know your passwords. A key that was made in
  the browser has no file until you save a copy from its menu. That copy works without your
  passkey. A passkey that you add in the settings opens the vault too, so it is a real spare.
  One from a setup link (`--mode add`) can only sign in until you let it open the vault; the
  settings and the Vault page say when that is still to do.
- Sync and vault operations are written to `/var/lib/portal/sync/audit.log`
  without private key blobs, passwords or terminal previews.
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
  A confirmation is good for five minutes, and only for the login that asked. Opening a
  locked browser confirms nothing. A copy of that same login can use a confirmation in those
  minutes. Sign the browser out in the settings to end every copy of its login.
- When a passkey is stolen, remove it in the settings. That ends the logins it made. What it
  confirmed in other browsers no longer counts, and those that can lock are locked again.
- The lock is for a device that somebody else picks up. After the time without use that is
  set for that browser, the server only still says whose it is. Terminals and live updates
  disconnect with the first request after that time, or else within a minute. The page hides
  everything, lets go of the terminals' text, and wipes the vault's unlock key and the key
  made from the passkey. A page that sleeps, on a phone in a pocket, does that as soon as it
  wakes up. A copy of the login is locked too. The sessions go on, and one of your passkeys
  opens it. The server decides: a clock that is set back or a restart opens nothing. An upload
  or a download that was under way goes on, out of sight.
- What the lock does not do:
  - It does nothing before its time. Whoever goes on using an open Portal keeps it open, and
    so does a stolen login that pretends to be used. Sign that browser out from another one.
  - It is as strong as what guards your passkey. Whoever can unlock the phone and use the
    passkeys in it can open Portal as well.
  - It does not clean the device. The addresses of your hosts and the names of open tabs
    stay in the browser's storage. A page that was open keeps the lists of hosts and
    snippets, a half filled in form for one of those, and what you wrote in the text box of
    a terminal and did not send yet, out of sight in its memory.
    Someone with the developer tools or full control of the device can find those. Every
    other dialog is closed, so no key or password stays in a form.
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
- Passwords are typed by a tap and never by themselves. Any program on a host can print
  "password:", also one that wants to steal it, and then the button appears as for `sudo`. The button
  says which password goes to which address, and nothing in it comes from the program. Tap it only when you
  expect the question. For a question about another machine, or with a password that belongs to another
  machine, you have to choose one first. That also goes for every question in a terminal from which somebody
  went on to another machine, for example with `ssh`. Portal sees that in the question of `ssh`, and in the name
  in the title and the folder: the first machine told the server what it calls itself. A machine that gives no
  name, or the name of the first one, goes unnoticed. In a session that was running before this browser tab opened
  it, nobody knows what happened before. There one tap is enough only after the title or the folder has named the
  first machine.
  Keys don't have this problem: a host never gets to see them.
- Whoever has a browser with a login and an open vault can use, see and copy the passwords and save
  the key files. A stolen login without the passkey cannot read them, but it can change the lists: point a
  host to another address or to another password, or delete entries. It cannot pass one password off
  as another, because its name is also inside what is encrypted, so the name on the button is
  right. The address is where it goes: look at that. A key is checked against the fingerprint in the list.
- A password that is typed goes through the server to the host, like everything you type. It is not in
  the recorded output, unless the program on the host shows what you type.
- "Put on a host" adds a public key to `authorized_keys` for good, also after the login ended. The
  key comes out of the encrypted entry, so a changed list cannot make you install somebody else's. A
  stolen login can add keys of its own to hosts with an open terminal, as it can run any command there. Keys that
  went through Portal are in the audit events (`key_install`); keys that somebody typed into a terminal are not.
- To connect with a vault key, the web client decrypts it in the browser and sends
  it to the server for that session. There it is a file while `ssh` signs in, in
  memory when `PORTAL_RUN_DIR` is a tmpfs, and it goes once the host has accepted it.
  The server's memory keeps it until the terminal closes.
- Whoever is signed in can read and write files on the hosts of running sessions, with
  the rights of the user of that terminal. That is no more than the terminal itself allows. It
  ends with the session: Portal keeps no way back to the host and no copy of a file.
- An upload gets its name only when it is complete. Nothing is replaced without a question,
  and a replaced file is never open to more people than before. Portal never replaces a
  link, nor what it leads to: on a host with more users, somebody else can turn it around.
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
- Alerts go through the push service of the browser: Google, Mozilla, Apple or Microsoft. It
  learns that your server sent something to your device and when, whether it is urgent, and
  that two alerts are about the same terminal, but not which one. Names and texts are
  encrypted for the browser, and all alerts are equally long. Turning alerts on is a choice
  per device, and the server contacts nobody before that.
- What an alert says shows on the lock screen of a phone, if its settings allow that: the
  name of the terminal, the message of the program, and of a command only its first words.
- Any program on a host can write such messages, so treat them like text in the terminal. The
  title is always the name of the terminal, which programs cannot change. Portal limits how
  long the texts are, how many workers a program can speak for and how often it alerts.
- Alerts of a browser end with its sign-in. A stolen login can send alerts to a browser of its
  own until then; the device shows in the settings and in the audit events. The server calls
  only the push services named above, so an address cannot make it call your own network.
- The key that signs alerts and the addresses of devices are in the database. Together they
  let somebody send alerts in Portal's name.
- Use a dedicated non-root user.
- Restrict access with Tailscale ACLs.
- Consider `PORTAL_ALLOWED_TARGETS` in shared environments.
- Set a finite `PORTAL_MAX_LOG_BYTES`.
- Passkeys are bound to the server's HTTPS host name and require HTTPS, except for
  localhost development domains such as `portal.localhost`. Renaming the
  server's host or tailnet invalidates its passkeys; use `owner-setup --mode reset`.
  Place Portal behind HTTPS and Tailscale or another private network boundary.
