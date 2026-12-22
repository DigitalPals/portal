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
| Vault | Argon2id and XChaCha20-Poly1305 in a worker | The desktop's format. Keys are decrypted in the browser, never on the Hub's disk. |

- `src/api` HTTP, sign-in and wire types. `src/data` synced data, tabs, sessions, preferences and connecting.
- `src/ui` the component kit. `src/shell` frame, tabs, navigation, overlays. `src/pages` one file per page.
- `src/terminal` everything xterm. Only `registry.ts` may be imported from outside; the rest loads lazily.
- `src/vault` vault access and cryptography. `vault.ts` is in the first load; the rest, such as `manage.ts`, is not.

## Rules

- **Never rebuild a synced object.** Payloads can hold fields this client does not know (port forwards, VNC settings).
  Edit in place through `edit()` in `src/data/sync.ts`, and leave optional fields out instead of writing `null`.
- **The settings payload is read-only here.** Appearance is stored per browser.
- **Secrets stay in memory.** No private key, vault secret or terminal text in storage, URLs, logs or errors. The one
  exception is the session key in `localStorage`: it is only half of the sign-in, and opens nothing without the cookie
  that scripts cannot read.
- **Every request goes through `src/api`.** Browsers send the Hub's cookie to all ports of its host, so the Hub also asks
  for the session key: a header on requests, `readEvents()` for event streams (`EventSource` cannot send headers) and
  `socketProtocols()` for WebSockets.
- **Edits outlive the sign-in.** What is not saved when the sign-in ends waits in memory for the same user. Signing out
  by choice asks first.
- **A vault secret has to prove itself.** Anyone signed in to the Hub can approve a request with a secret of their own,
  so this browser tries it on every entry of the vault before it uses it. When only a part opens, the owner decides. An
  empty vault proves nothing, so the first key is added in Portal desktop, never here. The code on the screen is of the
  key this browser made itself.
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
