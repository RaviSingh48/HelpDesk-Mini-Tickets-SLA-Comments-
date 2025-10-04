import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import path from 'path';

const app = express();

app.use(helmet());
app.use(cors());
app.use(express.json());
app.use(morgan('dev'));

const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  message: { error: { code: 'RATE_LIMIT' } },
  keyGenerator: (req) => req.header('X-User-Id') || ipKeyGenerator(req.ip as string),
});
app.use(limiter);

// Health and meta endpoints
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok' });
});

app.get('/api/_meta', (_req: Request, res: Response) => {
  res.json({
    name: 'HelpDesk Mini',
    version: '1.0.0',
    auth: { header: 'X-User-Id', info: 'Use /api/users to pick an id' },
    rate_limit_per_min: 60,
  });
});

// Error format helper
function errorResponse(
  code: string,
  message?: string,
  field?: string
) {
  return { error: { code, field, message } };
}

// Simple in-memory storage
type Role = 'user' | 'agent' | 'admin';
interface User {
  id: string;
  name: string;
  role: Role;
}

interface Comment {
  id: string;
  authorId: string;
  body: string;
  createdAt: number;
}

interface Ticket {
  id: string;
  title: string;
  description: string;
  priority: 'low' | 'medium' | 'high';
  status: 'open' | 'pending' | 'resolved' | 'closed';
  assigneeId?: string;
  requesterId: string;
  createdAt: number;
  updatedAt: number;
  version: number; // for optimistic locking
  dueAt: number; // SLA deadline
  comments: Comment[];
  timeline: Array<{ at: number; action: string; by?: string; details?: any }>;
}

import { randomUUID } from 'crypto';

const users: Record<string, User> = {};
const tickets: Record<string, Ticket> = {};

// Seed few users
function seedUsers() {
  const a: User = { id: randomUUID(), name: 'Alice User', role: 'user' };
  const b: User = { id: randomUUID(), name: 'Bob Agent', role: 'agent' };
  const c: User = { id: randomUUID(), name: 'Avery Admin', role: 'admin' };
  users[a.id] = a;
  users[b.id] = b;
  users[c.id] = c;
}
seedUsers();

// Public helper: list users for testing
app.get('/api/users', (_req: Request, res: Response) => {
  res.json({ users: Object.values(users) });
});

// Trivial auth via header X-User-Id
function auth(req: Request, res: Response, next: NextFunction) {
  const userId = req.header('X-User-Id');
  if (!userId || !users[userId]) {
    return res.status(401).json(errorResponse('UNAUTHENTICATED', 'Provide X-User-Id'));
  }
  (req as any).user = users[userId];
  next();
}

app.use(auth);

// SLA calculation: based on priority
function computeSlaDueAt(createdAt: number, priority: Ticket['priority']): number {
  const hours = priority === 'high' ? 4 : priority === 'medium' ? 24 : 72;
  return createdAt + hours * 60 * 60 * 1000;
}

// POST /api/tickets (idempotent)
const idempotencyCache = new Map<string, any>();
app.post('/api/tickets', (req: Request, res: Response) => {
  const key = req.header('Idempotency-Key');
  if (!key) return res.status(400).json(errorResponse('FIELD_REQUIRED', 'Idempotency-Key required', 'Idempotency-Key'));
  if (idempotencyCache.has(key)) return res.json(idempotencyCache.get(key));

  const { title, description, priority } = req.body || {};
  if (!title) return res.status(400).json(errorResponse('FIELD_REQUIRED', 'title required', 'title'));

  const now = Date.now();
  const ticket: Ticket = {
    id: randomUUID(),
    title,
    description: description || '',
    priority: priority || 'medium',
    status: 'open',
    requesterId: (req as any).user.id,
    assigneeId: undefined,
    createdAt: now,
    updatedAt: now,
    version: 1,
    dueAt: computeSlaDueAt(now, priority || 'medium'),
    comments: [],
    timeline: [{ at: now, action: 'created', by: (req as any).user.id, details: { title } }],
  };
  tickets[ticket.id] = ticket;
  const response = { id: ticket.id };
  idempotencyCache.set(key, response);
  res.status(201).json(response);
});

// GET /api/tickets list with search+pagination
app.get('/api/tickets', (req: Request, res: Response) => {
  const limit = Math.max(1, Math.min(100, parseInt(String(req.query.limit || '20'))));
  const offset = Math.max(0, parseInt(String(req.query.offset || '0')));
  const q = String(req.query.q || '').toLowerCase();

  let items = Object.values(tickets);
  if (q) {
    items = items.filter(t =>
      t.title.toLowerCase().includes(q) ||
      t.description.toLowerCase().includes(q) ||
      (t.comments[t.comments.length - 1]?.body.toLowerCase().includes(q) ?? false)
    );
  }

  items.sort((a, b) => b.updatedAt - a.updatedAt);
  const paged = items.slice(offset, offset + limit).map(t => ({
    id: t.id,
    title: t.title,
    status: t.status,
    priority: t.priority,
    dueAt: t.dueAt,
    breached: Date.now() > t.dueAt && t.status !== 'resolved' && t.status !== 'closed',
    updatedAt: t.updatedAt,
  }));
  const next_offset = offset + limit < items.length ? offset + limit : null;
  res.json({ items: paged, next_offset });
});

// GET /api/tickets/:id
app.get('/api/tickets/:id', (req: Request, res: Response) => {
  const t = tickets[req.params.id];
  if (!t) return res.status(404).json(errorResponse('NOT_FOUND'));
  const user = (req as any).user as User;
  if (user.role === 'user' && t.requesterId !== user.id) {
    return res.status(403).json(errorResponse('FORBIDDEN'));
  }
  const breached = Date.now() > t.dueAt && t.status !== 'resolved' && t.status !== 'closed';
  res.json({ ...t, breached });
});

// PATCH /api/tickets/:id optimistic locking
app.patch('/api/tickets/:id', (req: Request, res: Response) => {
  const t = tickets[req.params.id];
  if (!t) return res.status(404).json(errorResponse('NOT_FOUND'));

  const version = req.body?.version;
  if (version !== t.version) return res.status(409).json(errorResponse('STALE_VERSION', 'Provide latest version', 'version'));

  const user = (req as any).user as User;
  const allowed: Array<keyof Ticket> = ['title', 'description', 'priority', 'status', 'assigneeId'];
  const changes: Partial<Ticket> = {};
  for (const k of allowed) {
    if (k in (req.body || {})) (changes as any)[k] = (req.body as any)[k];
  }

  const now = Date.now();
  const updates: string[] = [];
  if (changes.title && changes.title !== t.title) { t.title = changes.title; updates.push('title'); }
  if (changes.description && changes.description !== t.description) { t.description = changes.description; updates.push('description'); }
  if (changes.priority && changes.priority !== t.priority) { t.priority = changes.priority; t.dueAt = computeSlaDueAt(t.createdAt, t.priority); updates.push('priority'); }
  // RBAC restrictions
  const canManage = user.role === 'agent' || user.role === 'admin';
  if (changes.status && changes.status !== t.status) {
    if (!canManage) return res.status(403).json(errorResponse('FORBIDDEN', 'Only agent/admin can change status'));
    t.status = changes.status;
    updates.push('status');
  }
  if (changes.assigneeId !== undefined && changes.assigneeId !== t.assigneeId) {
    if (!canManage) return res.status(403).json(errorResponse('FORBIDDEN', 'Only agent/admin can assign'));
    t.assigneeId = changes.assigneeId;
    updates.push('assigneeId');
  }

  t.updatedAt = now;
  t.version += 1;
  t.timeline.push({ at: now, action: 'updated', by: user.id, details: { updates } });

  res.json({ version: t.version, updatedAt: t.updatedAt });
});

// POST /api/tickets/:id/comments
app.post('/api/tickets/:id/comments', (req: Request, res: Response) => {
  const t = tickets[req.params.id];
  if (!t) return res.status(404).json(errorResponse('NOT_FOUND'));
  const body = String(req.body?.body || '').trim();
  if (!body) return res.status(400).json(errorResponse('FIELD_REQUIRED', 'body required', 'body'));

  const now = Date.now();
  const user = (req as any).user as User;
  // Only requester, assignee, or admin/agent can comment
  if (!(user.role === 'admin' || user.role === 'agent' || user.id === t.requesterId || user.id === t.assigneeId)) {
    return res.status(403).json(errorResponse('FORBIDDEN'));
  }
  const c: Comment = { id: randomUUID(), authorId: user.id, body, createdAt: now };
  t.comments.push(c);
  t.updatedAt = now;
  t.version += 1;
  t.timeline.push({ at: now, action: 'commented', by: user.id, details: { commentId: c.id } });
  res.status(201).json({ id: c.id, version: t.version });
});

// Static minimal UI
// Serve static UI
let publicDir = path.resolve(__dirname, '../public');
// Fallback when running from dist without copied assets
if (!publicDir.includes('/src/') && !publicDir.includes('src') ) {
  const srcPublic = path.resolve(process.cwd(), 'src/public');
  publicDir = srcPublic;
}
app.use(express.static(publicDir));
app.get('/', (_req: Request, res: Response) => res.sendFile(path.join(publicDir, 'login.html')));
app.get('/tickets', (_req: Request, res: Response) => res.sendFile(path.join(publicDir, 'tickets.html')));
app.get('/tickets/new', (_req: Request, res: Response) => res.sendFile(path.join(publicDir, 'new.html')));
app.get('/tickets/:id', (_req: Request, res: Response) => res.sendFile(path.join(publicDir, 'ticket.html')));

// Serve hackathon.json from project root
app.get('/.well-known/hackathon.json', (_req: Request, res: Response) => {
  const filePath = path.resolve(process.cwd(), '.well-known/hackathon.json');
  res.sendFile(filePath);
});

// Uniform error handler
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json(errorResponse('INTERNAL_ERROR'));
});

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`Server listening on ${port}`);
});
