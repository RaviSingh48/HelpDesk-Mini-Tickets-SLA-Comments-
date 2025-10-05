const express = require('express');
const Database = require('better-sqlite3');
const dayjs = require('dayjs');
const morgan = require('morgan');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const { z } = require('zod');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(morgan('dev'));
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));

const db = new Database(path.join(__dirname, '..', 'data.db'));

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK(role IN ('user','agent','admin')),
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open','assigned','resolved','closed')) DEFAULT 'open',
  priority TEXT NOT NULL CHECK(priority IN ('low','medium','high','urgent')) DEFAULT 'medium',
  requester_id TEXT NOT NULL,
  assignee_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  sla_due_at TEXT,
  last_comment_at TEXT,
  FOREIGN KEY (requester_id) REFERENCES users(id),
  FOREIGN KEY (assignee_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(ticket_id) REFERENCES tickets(id),
  FOREIGN KEY(author_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS timeline (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  actor_id TEXT,
  action TEXT NOT NULL,
  meta TEXT,
  created_at TEXT NOT NULL
);
`);

// seed minimal users with deterministic IDs
const DEMO_USER_ID = '11111111-1111-1111-1111-111111111111';
const DEMO_AGENT_ID = '22222222-2222-2222-2222-222222222222';
const DEMO_ADMIN_ID = '33333333-3333-3333-3333-333333333333';
db.prepare('INSERT OR IGNORE INTO users (id, role, name) VALUES (?, ?, ?)').run(DEMO_USER_ID, 'user', 'Alice User');
db.prepare('INSERT OR IGNORE INTO users (id, role, name) VALUES (?, ?, ?)').run(DEMO_AGENT_ID, 'agent', 'Bob Agent');
db.prepare('INSERT OR IGNORE INTO users (id, role, name) VALUES (?, ?, ?)').run(DEMO_ADMIN_ID, 'admin', 'Carol Admin');

function nowIso() { return dayjs().toISOString(); }

function computeSlaDue(priority) {
  // simple SLA: low 72h, medium 48h, high 24h, urgent 8h
  const hours = { low: 72, medium: 48, high: 24, urgent: 8 }[priority] || 48;
  return dayjs().add(hours, 'hour').toISOString();
}

// auth/roles via headers for simplicity
function requireRole(roles) {
  return (req, res, next) => {
    const role = req.header('x-role');
    const userId = req.header('x-user-id');
    if (!role || !userId) return res.status(401).json({ error: 'Missing x-role or x-user-id' });
    if (!roles.includes(role)) return res.status(403).json({ error: 'Forbidden' });
    req.auth = { role, userId };
    next();
  };
}

// Validation schemas
const CreateTicketSchema = z.object({
  title: z.string().min(3),
  description: z.string().min(1),
  priority: z.enum(['low','medium','high','urgent']).default('medium')
});

const PatchTicketSchema = z.object({
  title: z.string().min(3).optional(),
  description: z.string().min(1).optional(),
  status: z.enum(['open','assigned','resolved','closed']).optional(),
  priority: z.enum(['low','medium','high','urgent']).optional(),
  assigneeId: z.string().uuid().nullable().optional(),
  version: z.number().int()
});

const AddCommentSchema = z.object({
  body: z.string().min(1)
});

// helpers
function getTicket(id) {
  return db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
}

function logTimeline(ticketId, actorId, action, meta) {
  db.prepare('INSERT INTO timeline (id, ticket_id, actor_id, action, meta, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(uuidv4(), ticketId, actorId || null, action, meta ? JSON.stringify(meta) : null, nowIso());
}

// API endpoints
app.post('/api/tickets', requireRole(['user','agent','admin']), (req, res) => {
  const parse = CreateTicketSchema.safeParse(req.body);
  if (!parse.success) return res.status(400).json({ error: parse.error.flatten() });

  const id = uuidv4();
  const createdAt = nowIso();
  const slaDueAt = computeSlaDue(parse.data.priority);

  db.prepare(`INSERT INTO tickets (id, title, description, status, priority, requester_id, created_at, updated_at, version, sla_due_at)
              VALUES (?, ?, ?, 'open', ?, ?, ?, ?, 0, ?)`)
    .run(id, parse.data.title, parse.data.description, parse.data.priority, req.auth.userId, createdAt, createdAt, slaDueAt);

  logTimeline(id, req.auth.userId, 'created', { title: parse.data.title, priority: parse.data.priority });

  return res.status(201).json({ id });
});

app.get('/api/tickets', requireRole(['user','agent','admin']), (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit || 20)));
  const offset = Math.max(0, Number(req.query.offset || 0));
  const q = (req.query.q || '').toString().trim();
  const status = (req.query.status || '').toString().trim();

  let where = [];
  let params = {};
  if (q) {
    where.push(`(title LIKE @q OR description LIKE @q OR COALESCE((SELECT body FROM comments c WHERE c.ticket_id = tickets.id ORDER BY created_at DESC LIMIT 1), '') LIKE @q)`);
    params.q = `%${q}%`;
  }
  if (status) {
    where.push('status = @status');
    params.status = status;
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT *, (CASE WHEN sla_due_at < @now AND status NOT IN ('resolved','closed') THEN 1 ELSE 0 END) AS breached
                           FROM tickets ${whereSql}
                           ORDER BY created_at DESC
                           LIMIT @limit OFFSET @offset`).all({ ...params, limit, offset, now: nowIso() });

  return res.json({ items: rows, limit, offset, count: rows.length });
});

app.get('/api/tickets/:id', requireRole(['user','agent','admin']), (req, res) => {
  const ticket = getTicket(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'Not found' });
  const latestComment = db.prepare('SELECT * FROM comments WHERE ticket_id = ? ORDER BY created_at DESC LIMIT 1').get(ticket.id);
  return res.json({ ...ticket, latestComment });
});

app.patch('/api/tickets/:id', requireRole(['agent','admin']), (req, res) => {
  const ticket = getTicket(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'Not found' });

  const parse = PatchTicketSchema.safeParse(req.body);
  if (!parse.success) return res.status(400).json({ error: parse.error.flatten() });

  if (parse.data.version !== ticket.version) {
    return res.status(409).json({ error: 'Version conflict' });
  }

  const next = { ...ticket };
  const fields = [];
  if (parse.data.title !== undefined) { next.title = parse.data.title; fields.push('title'); }
  if (parse.data.description !== undefined) { next.description = parse.data.description; fields.push('description'); }
  if (parse.data.status !== undefined) { next.status = parse.data.status; fields.push('status'); }
  if (parse.data.priority !== undefined) { next.priority = parse.data.priority; next.sla_due_at = computeSlaDue(next.priority); fields.push('priority','sla_due_at'); }
  if (parse.data.assigneeId !== undefined) { next.assignee_id = parse.data.assigneeId; fields.push('assignee_id'); }

  const updatedAt = nowIso();
  const version = ticket.version + 1;
  next.updated_at = updatedAt;
  next.version = version;

  const setClauses = fields.map(f => `${f} = @${f}`).concat(['updated_at = @updated_at', 'version = @version']).join(', ');
  db.prepare(`UPDATE tickets SET ${setClauses} WHERE id = @id`).run({
    id: ticket.id,
    title: next.title,
    description: next.description,
    status: next.status,
    priority: next.priority,
    sla_due_at: next.sla_due_at,
    assignee_id: next.assignee_id,
    updated_at: next.updated_at,
    version: next.version
  });

  logTimeline(ticket.id, req.auth.userId, 'updated', { fields });

  return res.json({ ok: true, version });
});

app.post('/api/tickets/:id/comments', requireRole(['user','agent','admin']), (req, res) => {
  const ticket = getTicket(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'Not found' });
  const parse = AddCommentSchema.safeParse(req.body);
  if (!parse.success) return res.status(400).json({ error: parse.error.flatten() });

  const id = uuidv4();
  const createdAt = nowIso();
  db.prepare('INSERT INTO comments (id, ticket_id, author_id, body, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, ticket.id, req.auth.userId, parse.data.body, createdAt);

  db.prepare('UPDATE tickets SET last_comment_at = ?, updated_at = ?, version = version + 1 WHERE id = ?')
    .run(createdAt, createdAt, ticket.id);

  logTimeline(ticket.id, req.auth.userId, 'commented', {});

  return res.status(201).json({ id });
});

// Views
app.get('/tickets', (req, res) => {
  const q = (req.query.q || '').toString().trim();
  const limit = 50;
  const rows = db.prepare(`SELECT *, (CASE WHEN sla_due_at < @now AND status NOT IN ('resolved','closed') THEN 1 ELSE 0 END) AS breached
                           FROM tickets
                           WHERE (@q = '' OR title LIKE @qq OR description LIKE @qq)
                           ORDER BY created_at DESC LIMIT @limit`).all({ q, qq: `%${q}%`, limit, now: nowIso() });
  res.render('tickets/index', { tickets: rows, q });
});

app.get('/tickets/new', (req, res) => {
  res.render('tickets/new');
});

app.get('/tickets/:id', (req, res) => {
  const ticket = getTicket(req.params.id);
  if (!ticket) return res.status(404).send('Not found');
  const comments = db.prepare('SELECT c.*, u.name AS author_name FROM comments c LEFT JOIN users u ON u.id = c.author_id WHERE ticket_id = ? ORDER BY created_at ASC').all(ticket.id);
  const timeline = db.prepare('SELECT * FROM timeline WHERE ticket_id = ? ORDER BY created_at ASC').all(ticket.id);
  res.render('tickets/show', { ticket, comments, timeline });
});

app.post('/tickets', (req, res) => {
  // convenience form post wrapper to API
  const { title, description, priority } = req.body;
  const response = CreateTicketSchema.safeParse({ title, description, priority });
  if (!response.success) return res.status(400).send('Invalid');
  const id = uuidv4();
  const createdAt = nowIso();
  const slaDueAt = computeSlaDue(response.data.priority);
  db.prepare(`INSERT INTO tickets (id, title, description, status, priority, requester_id, created_at, updated_at, version, sla_due_at)
              VALUES (?, ?, ?, 'open', ?, ?, ?, ?, 0, ?)`)
    .run(id, response.data.title, response.data.description, response.data.priority, DEMO_USER_ID, createdAt, createdAt, slaDueAt);
  logTimeline(id, DEMO_USER_ID, 'created', { title: response.data.title, priority: response.data.priority });
  res.redirect(`/tickets/${id}`);
});

app.get('/', (req, res) => res.redirect('/tickets'));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server listening on http://localhost:${PORT}`);
});
