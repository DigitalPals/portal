# API v2 schemas

JSON Schemas of what the web client and the server say to each other. Both ship in one executable, so they always fit;
the schemas keep their tests honest. `docs/api.md` describes the API.

Requests are stricter than answers: answers use `additionalProperties: true`.

| Schema | For |
| --- | --- |
| `api-info-response` | `GET /api/info` |
| `sessions-response`, `session-update-*`, `session-delete-response` | `/api/sessions` |
| `terminal-start-request`, `terminal-control-message` | The WebSocket `/api/sessions/terminal` |
| `sync-v2-*`, `sync-event` | `/api/sync/v2` and its event stream |

Signing in (`/api/web/session`), the raw output of a session and the web client's pages have no schema.

`fixtures/vault-key-desktop.json` was made by the old desktop app and `fixtures/vault-key-web.json` by the web client.
Vaults still hold entries of both kinds, so both must stay readable.
