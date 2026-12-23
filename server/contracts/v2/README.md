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

`fixtures/vault-key.json` and `fixtures/vault-password.json` are a key and a password as the vault stores them. Vaults hold
such entries, so they must stay readable.
