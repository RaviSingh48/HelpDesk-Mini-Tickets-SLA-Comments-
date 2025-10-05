## HelpDesk Mini — Tickets + SLA + Comments

This is a minimal HelpDesk app implementing ticketing with SLA timers, assignments, threaded comments, searchable listing, and role-based access. It exposes JSON APIs and simple EJS pages.

### Stack
- Node.js + Express
- SQLite (better-sqlite3)
- EJS server-rendered views

### Run
```bash
npm install
npm run dev
# Server: http://localhost:3000
```

The app requires two headers on every request to enforce role access:
- `x-role`: one of `user`, `agent`, `admin`
- `x-user-id`: any UUID/string representing the acting user

For browser pages, set these once using DevTools or a browser extension. Example curl usage is shown below.

### APIs
- `POST /api/tickets` — create ticket
  - body: `{ title, description, priority }`
  - computes `sla_due_at` based on priority (low 72h, medium 48h, high 24h, urgent 8h)
- `GET /api/tickets?limit&offset&q&status` — list with search and pagination
- `GET /api/tickets/:id` — fetch single ticket including latest comment
- `PATCH /api/tickets/:id` — optimistic locking via `version` in body
- `POST /api/tickets/:id/comments` — add comment and updates ticket `last_comment_at`

All endpoints require headers `x-role` and `x-user-id`. PATCH requires role `agent` or `admin`.

### Example usage
```bash
BASE=http://localhost:3000
HDR=(-H "x-role: user" -H "x-user-id: 11111111-1111-1111-1111-111111111111" -H "Content-Type: application/json")

# Create
curl -s ${HDR[@]} -d '{"title":"Printer down","description":"Office A","priority":"high"}' $BASE/api/tickets | jq

# List
curl -s ${HDR[@]} "$BASE/api/tickets?limit=10&offset=0&q=printer" | jq

# Get by id
TID="<id from create>"
curl -s ${HDR[@]} $BASE/api/tickets/$TID | jq

# Patch (as agent)
AG=(-H "x-role: agent" -H "x-user-id: 22222222-2222-2222-2222-222222222222" -H "Content-Type: application/json")
curl -s ${AG[@]} -d '{"status":"assigned","version":0}' $BASE/api/tickets/$TID | jq

# Comment
curl -s ${HDR[@]} -d '{"body":"We are looking into this"}' $BASE/api/tickets/$TID/comments | jq
```

### Pages
- `/tickets` — listing with search and SLA breach highlighting
- `/tickets/new` — simple form to create
- `/tickets/:id` — details, comments, and timeline

### Notes
- SLA breach is calculated as `sla_due_at < now` while status is not `resolved` or `closed`.
- Timeline logs actions: `created`, `updated`, `commented` with metadata.
- SQLite database file is created at `data.db` in project root.
