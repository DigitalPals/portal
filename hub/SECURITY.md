# Security Policy

Portal Hub is designed to run behind Tailscale and should not be exposed to
the public internet.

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

- Session logs may contain secrets. Protect `/var/lib/portal-hub`.
- Synced hosts, settings, and snippets are readable by anyone who can read the
  Hub state directory.
- Vault private keys are stored as client-side encrypted blobs. Hub must never
  receive the vault passphrase, derived key, or decrypted private key material.
- In the web client the owner's passkey opens the vault. The Hub stores the vault's
  unlock key only as each passkey sealed it (WebAuthn PRF), so its database opens
  nothing. A stolen login can delete vault entries, like any client, and start a new
  vault once it is empty. It cannot replace the unlock key of entries that are there. If it gets there before your first sign-in in a browser, your
  passkey can't open the vault until you reset it; nothing is lost then. Someone who can use the passkey can use every key in the vault.
- The web client keeps the key made from the passkey in the browser until you sign out,
  or until the page next opens after the login ended. A reload then needs no question.
  Page scripts can use it but not read it. A copy of the browser's profile with a login
  that still works can open the vault: sign out on computers that are not yours.
- A passkey that is lost with every copy, or a passkey reset, makes the entries that it
  opened unreadable for good. Keep the key files. A second passkey only helps after you
  signed in with it once and unlocked the vault with the first; the Vault page says when
  that is still to do.
- Sync and vault operations are written to `/var/lib/portal-hub/sync/audit.log`
  without private key blobs or terminal previews.
- Web authentication stores users, OAuth tokens, profiles, and web audit events
  in `/var/lib/portal-hub/hub.db`. Protect this database like credential data.
- The web client signs in with the same passkey. The login has two halves: a cookie
  that page scripts cannot read, and a key in the page's own storage. Browsers send
  the cookie to other ports of the Hub's host name too, but it is worth nothing
  without the key. The Hub stores only hashes of both. Requests with the cookie are
  accepted from the Hub's own address only, also for reads and the terminal
  WebSocket.
- A page on the Hub's own address (another path in Tailscale Serve, for example) can
  use both halves. Give the Hub a host name of its own.
- A web client login ends 30 days after its last use, 90 days after signing in, by
  signing out in that browser or everywhere, or by a passkey reset. Its terminals and
  live updates then disconnect: within about a second, or a minute after it
  expires. Only opening the web client counts as use, not a page that stays open.
- A passkey reset also disconnects the terminals and live updates of Portal desktop
  and Android. The expiry of their short-lived access tokens does not.
- Disconnecting never ends the terminal session on the Hub. End the session itself to
  stop what runs in it.
- To connect with a vault key, the web client decrypts it in the browser and sends
  it to the Hub for that session, like Portal desktop does.
- The owner signs in with passkeys only. Creating the owner, adding a passkey
  and recovery all need a one-time setup link from `portal-hub owner-setup`,
  which only the local service administrator can run; SSH access to the server
  is the recovery path. Links are single use, expire after 30 minutes and are
  stored only as hashes.
- The Hub asks before it trusts an SSH host key and stores only the key it showed.
  Hosts that an older Hub accepted keep all the keys stored then. The Hub asks again
  when one of those changes. A new key replaces the old ones of that host, or it is
  not trusted. `@revoked` and `@cert-authority` lines in `known_hosts` stay as they
  are, and SSH obeys them.
- One device can only push out its own unfinished sign-ins and Android pairing codes,
  not those of others. Hub tells devices apart by the address that Tailscale Serve
  reports. The audit log keeps the latest 1000 failed sign-ins.
- Use a dedicated non-root user.
- Use forced-command SSH keys.
- Restrict access with Tailscale ACLs.
- Consider `PORTAL_HUB_ALLOWED_TARGETS` in shared environments.
- Set a finite `PORTAL_HUB_MAX_LOG_BYTES`.
- Passkeys are bound to the Hub's HTTPS host name and require HTTPS, except for
  localhost development domains such as `portal-hub.localhost`. Renaming the
  Hub's host or tailnet invalidates its passkeys; use `owner-setup --mode reset`.
  Place the Hub behind HTTPS and Tailscale or another private network boundary.
