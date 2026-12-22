# Portal Hub API v2 Contract

These JSON Schemas are the canonical wire contract for Portal Hub API v2.
Portal desktop and Portal Android should reject unsupported `api_version`
values, but must tolerate additive response fields inside a supported version.

Request schemas are intentionally stricter than response schemas. Responses use
`additionalProperties: true` so Hub can add non-breaking fields without forcing
client upgrades.

Covered surfaces:

- `GET /api/info`
- `GET /api/sessions`
- `PATCH /api/sessions/{id}`
- `DELETE /api/sessions/{id}`
- `GET /api/sessions/terminal` WebSocket start and control messages, including
  the optional flow control (`flow_control` in the start request, then `ack`) and
  `ping`/`pong`
- `GET /api/sync/v2`
- `PUT /api/sync/v2`
- `GET /api/sync/v2/events` SSE event payloads
- Vault enrollment create/list/get/approve payloads

Browser sign-in (`/api/web/session`), the raw session output
(`GET /api/sessions/{id}/output`) and the web client's pages have no schema. Only
the web client uses them, and it ships inside the same Hub. They are described in
`hub/docs/api.md`. `capabilities.web_client` in `GET /api/info` tells whether a
Hub contains the client.

Compatibility rule of thumb:

- Increment `api_version` for breaking wire changes.
- Add fields without incrementing `api_version` only when existing clients can
  safely ignore them.
- Keep enum expansion conservative; older clients may not understand new
  values even when the schema allows them.
