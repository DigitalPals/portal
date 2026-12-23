# Web client

What people see of Portal. The server serves it, signs the owner in with their passkey, runs the SSH sessions and
stores the profile. There is no other backend and no direct connection to a host.

```bash
npm ci
npm run mock     # a pretend server with demo data on 127.0.0.1:8787
npm run dev      # http://localhost:5173, uses the mock server
MOCK=signed-out npm run mock   # starts at the sign-in page; other modes are at the top of dev/mock-server.mjs
PORTAL_SERVER=http://portal.localhost:8080 npm run dev   # uses a real server; open http://portal.localhost:5173
npm run check    # types, unit tests, production build
```

`npm run build` writes `dist/`. `cargo build` embeds that folder in the server's executable; without it the
server still builds and says that the web client is missing.

## How it is built

| Part | Choice | Why |
| --- | --- | --- |
| UI | SolidJS 1.9, plain CSS | Fine-grained updates. The same small app is 7 KB compressed, against 23 KB on Solid 2.0. |
| Terminal | xterm.js 6 with its WebGL renderer | Loaded after the first page is up. Terminals on screen own a GPU context, hidden ones do not. |
| Data | One store, live updates over SSE | Edits show at once and are applied again after a conflict. |
| Vault | Opened by the passkey (WebAuthn PRF); Argon2id and XChaCha20-Poly1305 in a worker | Signing in is all it takes. The entries are decrypted in the browser, never on the server's disk. |
| New keys | Ed25519 from WebCrypto, written as an OpenSSH file (`vault/makeKey.ts`) | A phone has no key files. No library is needed for one format. |

- `src/api` HTTP, sign-in and wire types. `src/data` synced data, tabs, sessions, preferences and connecting.
- `src/ui` the component kit. `src/shell` frame, tabs, navigation, overlays. `src/pages` one file per page.
- `src/files` the files of a host: the dialog, uploads, and what a path in a terminal leads to. All of it loads lazily.
- `src/terminal` everything xterm. Only `registry.ts` may be imported from outside; the rest loads lazily.
- `public/sw.js` the service worker. It only shows alerts and opens the terminal behind one. `src/data/alerts.ts` is its
  other half.
- `src/vault` vault access and cryptography. `vault.ts` and `passkey.ts` are in the first load; the rest, such as
  `manage.ts`, is not.

### Typing on a phone

Keyboards on Android press no keys: they change the text of a field, and change it again when somebody taps a suggestion.
xterm.js guesses from that what was typed and gets it wrong (xtermjs/xterm.js#3600). So on Android `terminal/typing.ts` takes
its text field over and keeps the field and the line in the terminal equal: after every change it sends what differs.
Everything else that reaches the terminal (Enter, an arrow, a paste) must go through `send()` or `paste()` of the pane, which
make the field forget the line. A new line at the end of a text from the keyboard's own clipboard comes as an Enter within two
milliseconds. That one is held back, so that a paste waits for a finger; a script that types on a phone has to wait 30 ms before
its Enter. `terminal/Compose.tsx` is a normal text field for longer texts, with the help of the keyboard;
what is in it stays in memory.

### Messages

A modal dialog makes everything outside it dead, so messages (`ui/toast.tsx`) move into the dialog in front (`takeMessages()` in
`ui/Dialog.tsx`) and back when it closes. `terminal/room.ts` says where they can stand over a terminal: above whatever is at
the bottom there, and on a phone below the tabs when somebody types at the bottom. While one is shown it only moves up, and
only with a reason: somebody may be about to press its button. A phone shows one at a time, the newest. The time of a message
only runs out while it is in sight, so none is lost behind another one or behind the lock. Give an action `leads` when it goes
somewhere else: then the dialogs in front close first, each in its own way, and a form offers its text back.

What a message or another part of the page wants to type goes through `put()` of the terminal's handle. It lands in the text box
when that is open, and in the terminal otherwise.

### Terminals beside each other

Tabs with the same `group` are on screen together, and stand next to each other in the list. `lib/split.ts` knows where each
one lies, `data/splits.ts` makes and ends groups, and `TerminalDeck.tsx` lays them out. `currentTab()` is the one that keys go
to, `shownTabs()` are all on screen. Below 900 px there is only room for the one in use; the groups stay.

## Rules

- **Never rebuild a synced object.** Payloads can hold fields this version does not know, from a newer one in another browser.
  Edit in place through `edit()` in `src/data/sync.ts`, and leave optional fields out instead of writing `null`.
- **Appearance belongs to the browser.** It is not synced.
- **Secrets stay in memory.** No private key, password, vault secret or terminal text in storage, URLs, logs or errors.
  A password is bytes and gets wiped, except in the field where it is typed and where the owner asked to see or copy it. Two things
  are stored until the sign-in ends, and neither opens anything alone. The session key in `localStorage` is half of the sign-in;
  scripts cannot read the other half, a cookie. The key made from the passkey is in IndexedDB, where scripts can use it
  but not read it, and it needs what the server only gives to who is signed in. Signing out and locking wipe the second one.
- **Every request goes through `src/api`.** Browsers send the server's cookie to all ports of its host, so the server also asks
  for the session key: a header on requests, `readEvents()` for event streams (`EventSource` cannot send headers),
  `socketProtocols()` for WebSockets and `download()` for links, which gets an address that works once. Uploads use
  `XMLHttpRequest`, because `fetch` does not say how far it is.
- **A lock stops the app.** The server answers `423`, and `src/api/http.ts` lets that request wait until a passkey has opened
  Portal. The page takes everything out of sight and out of memory, like after signing out. Only the synced lists stay, and a
  form for a host, a group or a snippet with what is typed in it (`src/ui/resting.ts`, `WAIT` in `src/data/away.ts`). Any other
  dialog closes, because it can hold a key or a password.
- **The service worker answers no requests and caches nothing,** so an old Portal can never come back. It cannot prove who
  is signed in, so it asks nothing of the server either: a page does that.
- **What programs say is shown as text and never believed.** It comes from hosts. Say which terminal it is from.
- **Edits outlive the sign-in.** What is not saved when the sign-in ends waits in memory for the same user. Signing out
  by choice asks first.
- **The passkey opens the vault, nothing else does.** Its PRF answer becomes a key, that key opens the vault secret that
  the server keeps sealed, and that secret opens the entries. The answer and the secret never go to the server. The first
  sign-in makes the secret, and nobody has to approve anything.
- **A passkey reset leaves locked entries.** The vault has a new secret then, and does not open the keys and passwords that
  are there. That is normal, not an error: ask for the key file or the password once and encrypt it again under the same ID,
  because hosts name it.
- **The list of the vault is a claim.** Somebody with a stolen login can change it. `openEntry()` checks the fingerprint of a
  key and the name of a password against what is encrypted, and what goes onto a host comes from the private key itself.
- **A password is offered, never typed by itself.** All that is known of a question is text that any program can print
  (`terminal/question.ts`). So `Fill.tsx` types one password per tap, looks again right before it types, shows the names and
  the address that the owner knows and no text of the program, and makes them choose when the password or the question is
  about another machine.
- **What a host says is not to be trusted.** Names of files go through `visible()` before they are shown and through `quote()` before
  they are typed in a terminal, and a name with a new line in it is never typed.
- **Check before encrypting.** A passkey reset in another browser leaves a dead secret in a page that stayed open, so
  `confirmVault()` comes before anything is encrypted.
- **First load stays small:** JavaScript under 40 KB and CSS under 10 KB, compressed. Load anything big lazily.
- No CDN, no inline script, no `eval`: the server sends a strict Content-Security-Policy.

## Look and feel

Quiet, dense and quick: a dark frame, one raised panel, blue only for the main action, the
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
