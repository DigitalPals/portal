# Portal Web

Portal in a browser. It is a client of Portal Hub only: the Hub serves it, signs the owner in with their passkey,
runs the SSH sessions and stores the profile. There is no other backend and no direct connection to a host.

```bash
npm ci
npm run mock     # a pretend Hub with demo data on 127.0.0.1:8787
npm run dev      # http://localhost:5173, uses the mock Hub
MOCK=signed-out npm run mock   # starts at the sign-in page; other modes are at the top of dev/mock-hub.mjs
PORTAL_HUB=http://portal-hub.localhost:8080 npm run dev   # uses a real Hub; open http://portal-hub.localhost:5173
npm run check    # types, unit tests, production build
```

`npm run build` writes `dist/`. `cargo build -p portal-hub` embeds that folder in the Hub executable; without it the
Hub still builds and says that the web client is missing.

## How it is built

| Part | Choice | Why |
| --- | --- | --- |
| UI | SolidJS 1.9, plain CSS | Fine-grained updates. The same small app is 7 KB compressed, against 23 KB on Solid 2.0. |
| Terminal | xterm.js 6 with its WebGL renderer | Loaded after the first page is up. The visible terminal owns a GPU context, hidden ones do not. |
| Data | One store, live updates over SSE | Edits show at once and are applied again after a conflict. |
| Vault | Opened by the passkey (WebAuthn PRF); Argon2id and XChaCha20-Poly1305 in a worker | Signing in is all it takes. The entries have the desktop's format and are decrypted in the browser, never on the Hub's disk. |

- `src/api` HTTP, sign-in and wire types. `src/data` synced data, tabs, sessions, preferences and connecting.
- `src/ui` the component kit. `src/shell` frame, tabs, navigation, overlays. `src/pages` one file per page.
- `src/terminal` everything xterm. Only `registry.ts` may be imported from outside; the rest loads lazily.
- `src/vault` vault access and cryptography. `vault.ts` and `passkey.ts` are in the first load; the rest, such as
  `manage.ts`, is not.

## Rules

- **Never rebuild a synced object.** Payloads can hold fields this client does not know (port forwards, VNC settings).
  Edit in place through `edit()` in `src/data/sync.ts`, and leave optional fields out instead of writing `null`.
- **The settings payload is read-only here.** Appearance is stored per browser.
- **Secrets stay in memory.** No private key, vault secret or terminal text in storage, URLs, logs or errors. Two things
  are stored until the sign-in ends, and neither opens anything alone. The session key in `localStorage` is half of the sign-in;
  scripts cannot read the other half, a cookie. The key made from the passkey is in IndexedDB, where scripts can use it
  but not read it, and it needs what the Hub only gives to who is signed in.
- **Every request goes through `src/api`.** Browsers send the Hub's cookie to all ports of its host, so the Hub also asks
  for the session key: a header on requests, `readEvents()` for event streams (`EventSource` cannot send headers) and
  `socketProtocols()` for WebSockets.
- **Edits outlive the sign-in.** What is not saved when the sign-in ends waits in memory for the same user. Signing out
  by choice asks first.
- **The passkey opens the vault, nothing else does.** Its PRF answer becomes a key, that key opens the vault secret that
  the Hub keeps sealed, and that secret opens the entries. The answer and the secret never go to the Hub. The first
  sign-in makes the secret, and nobody has to approve anything.
- **Other clients have secrets of their own.** An entry from Portal desktop, or from before a passkey reset, does not open
  with the passkey. That is normal, not an error: ask for the key file once and add an entry of our own. Never touch the
  other entry, because the desktop still needs it. Entries with the same fingerprint are one key (`vault/entries.ts`);
  hosts name the oldest.
- **Check before encrypting.** A passkey reset in another browser leaves a dead secret in a page that stayed open, so
  `confirmVault()` comes before anything is encrypted.
- **Another device gets the secret only when the owner says so,** for the exact key behind the code on the screen.
- **First load stays small:** JavaScript under 40 KB and CSS under 10 KB, compressed. Load anything big lazily.
- No CDN, no inline script, no `eval`: the Hub sends a strict Content-Security-Policy.

## Look and feel

Quiet, dense and quick, close to Portal desktop: a dark frame, one raised panel, blue only for the main action, the
current place and focus.

- Use the kit and the tokens in `src/styles/base.css`. No raw colours in pages, so all six themes work.
- Type: 13 to 14 px, weights 450 and 550, headings 620. `.mono` for addresses, commands and fingerprints.
- Space in steps of 4. Radius 8 for controls, 12 for cards, 14 for dialogs. Hairlines (`--line`), not boxes in boxes.
- One primary button per view. Actions on a card appear on hover and focus, and always on touch.
- Motion under 200 ms and only to explain a change. Honour reduced motion.
- Every state is designed: loading (skeletons, no spinners for lists), empty (what this is, one action), error (what
  happened, what to do), and long names.
- Keyboard first: every action reachable, visible focus, Escape closes, focus returns to where it was.
- Words: short, plain, sentence case. Buttons say what happens ("Save host"). No "successfully", no "please".
- Destructive actions name the thing and use the danger style. Prefer undo to a question where undo is possible.
