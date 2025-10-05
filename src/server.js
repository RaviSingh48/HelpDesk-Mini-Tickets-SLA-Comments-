const express = require('express');
const bodyParser = require('body-parser');
const { openDb, migrate } = require('./db');
const { computeDueAt, isBreached } = require('./sla');
const { requireRole, getAuth, checkOptimistic } = require('./auth');
const { v4: uuidv4 } = require('uuid');

migrate();

const app = express();
app.use(bodyParser.json());

function nowIso() {
  return new Date().toISOString();
}

// Seed a few users if none exist
(function seedUsers() {
  const db = openDb();
  const count = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  if (count === 0) {
    const ins = db.prepare('INSERT INTO users (id, name, role) VALUES (?,?,?)');
    ins.run('u1', 'Alice User', 'user');
    ins.run('a1', 'Andy Agent', 'agent');
    ins.run('x1', 'Ada Admin', 'admin');
  }
  db.close();
})();

// POST /api/tickets
app.post('/api/tickets', requireRole(['user','agent','admin']), (req, res) => {
  const { title, description, priority = 'normal', assigneeId } = req.body || {};
  if (!title || !description) return res.status(400).json({ error: 'title and description required' });
  const { userId } = getAuth(req);
  const createdAt = nowIso();
  const dueAt = computeDueAt(createdAt, priority);
  const id = uuidv4();
  const db = openDb();
  const insert = db.prepare(`INSERT INTO tickets (id,title,description,status,priority,requester_id,assignee_id,created_at,updated_at,due_at,version)
  VALUES (?,?,?,?,?,?,?,?,?,?,0)`);
  insert.run(id, title, description, 'open', priority, userId, assigneeId || null, createdAt, createdAt, dueAt);
  // timeline entry
  db.prepare('INSERT INTO timeline (id,ticket_id,at,type,data) VALUES (?,?,?,?,?)')
    .run(uuidv4(), id, createdAt, 'created', JSON.stringify({ title, priority, requesterId: userId, assigneeId }));
  db.close();
  return res.status(201).json({ id });
});

// GET /api/tickets list with search, pagination, breached filter
app.get('/api/tickets', requireRole(['user','agent','admin']), (req, res) => {
  const { q = '', limit = '20', offset = '0', breached } = req.query;
  const db = openDb();
  const where = [];
  const params = {};
  if (q) {
    where.push('(title LIKE @q OR description LIKE @q)');
    params.q = `%${q}%`;
  }
  if (breached === 'true') {
    where.push('(due_at IS NOT NULL AND due_at < @now)');
    params.now = nowIso();
  }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const sql = `SELECT t.*, (SELECT body FROM comments c WHERE c.ticket_id = t.id ORDER BY created_at DESC LIMIT 1) AS latest_comment
               FROM tickets t ${whereSql}
               ORDER BY created_at DESC
               LIMIT @limit OFFSET @offset`;
  const rows = db.prepare(sql).all({ ...params, limit: Number(limit), offset: Number(offset) });
  rows.forEach(r => { r.breached = isBreached(r.due_at); });
  const total = db.prepare(`SELECT COUNT(*) AS c FROM tickets t ${whereSql}`).get(params).c;
  db.close();
  return res.json({ total, items: rows });
});

// GET /api/tickets/:id
app.get('/api/tickets/:id', requireRole(['user','agent','admin']), (req, res) => {
  const { id } = req.params;
  const db = openDb();
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
  if (!ticket) { db.close(); return res.status(404).json({ error: 'not found' }); }
  ticket.breached = isBreached(ticket.due_at);
  const comments = db.prepare('SELECT * FROM comments WHERE ticket_id = ? ORDER BY created_at ASC').all(id);
  const timeline = db.prepare('SELECT * FROM timeline WHERE ticket_id = ? ORDER BY at ASC').all(id);
  db.close();
  return res.json({ ticket, comments, timeline });
});

// PATCH /api/tickets/:id with optimistic locking via version
app.patch('/api/tickets/:id', requireRole(['agent','admin']), (req, res) => {
  const { id } = req.params;
  const { title, description, status, priority, assigneeId, expectedVersion } = req.body || {};
  const db = openDb();
  const current = db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
  if (!current) { db.close(); return res.status(404).json({ error: 'not found' }); }
  if (!checkOptimistic(expectedVersion, current.version)) {
    db.close();
    return res.status(409).json({ error: 'stale_version', currentVersion: current.version });
  }
  const updates = [];
  const params = { id };
  const timelineData = {};
  if (title && title !== current.title) { updates.push('title = @title'); params.title = title; timelineData.title = { from: current.title, to: title }; }
  if (description && description !== current.description) { updates.push('description = @description'); params.description = description; }
  if (status && status !== current.status) { updates.push('status = @status'); params.status = status; timelineData.status = { from: current.status, to: status }; }
  if (priority && priority !== current.priority) {
    updates.push('priority = @priority'); params.priority = priority; timelineData.priority = { from: current.priority, to: priority };
    const newDue = computeDueAt(current.created_at, priority);
    updates.push('due_at = @due_at'); params.due_at = newDue;
  }
  if (typeof assigneeId !== 'undefined' && assigneeId !== current.assignee_id) {
    updates.push('assignee_id = @assignee_id'); params.assignee_id = assigneeId || null; timelineData.assigneeId = { from: current.assignee_id, to: assigneeId || null };
  }
  if (updates.length === 0) { db.close(); return res.json({ updated: false, version: current.version }); }
  updates.push('updated_at = @updated_at'); params.updated_at = nowIso();
  updates.push('version = version + 1');
  const sql = `UPDATE tickets SET ${updates.join(', ')} WHERE id = @id`;
  db.prepare(sql).run(params);
  const newRow = db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
  db.prepare('INSERT INTO timeline (id,ticket_id,at,type,data) VALUES (?,?,?,?,?)')
    .run(uuidv4(), id, params.updated_at, 'updated', JSON.stringify(timelineData));
  db.close();
  return res.json({ updated: true, version: newRow.version });
});

// POST /api/tickets/:id/comments (threaded)
app.post('/api/tickets/:id/comments', requireRole(['user','agent','admin']), (req, res) => {
  const { id } = req.params;
  const { body, parentId } = req.body || {};
  if (!body) return res.status(400).json({ error: 'body required' });
  const db = openDb();
  const ticket = db.prepare('SELECT id FROM tickets WHERE id = ?').get(id);
  if (!ticket) { db.close(); return res.status(404).json({ error: 'not found' }); }
  if (parentId) {
    const parent = db.prepare('SELECT id FROM comments WHERE id = ? AND ticket_id = ?').get(parentId, id);
    if (!parent) { db.close(); return res.status(400).json({ error: 'invalid parentId' }); }
  }
  const { userId } = getAuth(req);
  const createdAt = nowIso();
  const commentId = uuidv4();
  db.prepare('INSERT INTO comments (id,ticket_id,author_id,body,parent_id,created_at) VALUES (?,?,?,?,?,?)')
    .run(commentId, id, userId, body, parentId || null, createdAt);
  db.prepare('INSERT INTO timeline (id,ticket_id,at,type,data) VALUES (?,?,?,?,?)')
    .run(uuidv4(), id, createdAt, 'commented', JSON.stringify({ commentId, parentId: parentId || null, authorId: userId }));
  db.close();
  return res.status(201).json({ id: commentId });
});

// Basic pages for demonstration
app.get('/tickets', (req, res) => {
  res.send('<h1>Tickets</h1>');
});
app.get('/tickets/new', (req, res) => {
  res.send('<h1>New Ticket</h1>');
});
app.get('/tickets/:id', (req, res) => {
  res.send(`<h1>Ticket ${req.params.id}</h1>`);
});

app.get('/', (req, res) => res.redirect('/tickets'));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('HelpDesk Mini listening on port ' + PORT);
});
