# HelpDesk Mini (Tickets + SLA + Comments)

Minimal Express + TS app implementing required APIs and UI.

## Run

```bash
npm run dev
```

Open `http://localhost:3000/` and select a user. Client stores `X-User-Id` for requests.

## APIs

- POST `/api/tickets` (Idempotency-Key required) → `{ id }`
- GET `/api/tickets?limit&offset&q` → `{ items, next_offset }`
- GET `/api/tickets/:id` → ticket + `breached`
- PATCH `/api/tickets/:id` (optimistic `version`) → `{ version, updatedAt }`
- POST `/api/tickets/:id/comments` → `{ id, version }`
- GET `/api/users` → seeded users to help auth
- GET `/api/health`, `/api/_meta`

### Error format

```json
{ "error": { "code": "FIELD_REQUIRED", "field": "email", "message": "Email is required" } }
```

## Notes

- **Pagination**: `limit` (1–100) and `offset`. Response includes `next_offset` or `null`.
- **Idempotency**: All POST creates require `Idempotency-Key`; repeated key returns the original response.
- **Rate limits**: 60 req/min per `X-User-Id` (falls back to IP). Exceed → `429 { "error": { "code":"RATE_LIMIT" } }`.
- **Auth & RBAC**: `X-User-Id` header selects a seeded user with role `user`, `agent`, or `admin`. Users may view only their own tickets; agents/admins can manage status/assignments.
- **Optimistic locking**: PATCH requires matching `version`. Stale → `409` with code `STALE_VERSION`.
- **SLA**: due time computed from creation: high=4h, medium=24h, low=72h. `breached` is true if now > `dueAt` and status not resolved/closed.

## Seed

Three users are seeded at boot. Use `/api/users` to get their IDs.

## Submission

`/.well-known/hackathon.json` provided. CORS open. UI pages: `/tickets`, `/tickets/new`, `/tickets/:id`.
