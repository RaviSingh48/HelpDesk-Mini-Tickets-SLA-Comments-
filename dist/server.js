"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const cors_1 = __importDefault(require("cors"));
const helmet_1 = __importDefault(require("helmet"));
const morgan_1 = __importDefault(require("morgan"));
const express_rate_limit_1 = __importStar(require("express-rate-limit"));
const path_1 = __importDefault(require("path"));
const app = (0, express_1.default)();
app.use((0, helmet_1.default)());
app.use((0, cors_1.default)());
app.use(express_1.default.json());
app.use((0, morgan_1.default)('dev'));
const limiter = (0, express_rate_limit_1.default)({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    message: { error: { code: 'RATE_LIMIT' } },
    keyGenerator: (req) => req.header('X-User-Id') || (0, express_rate_limit_1.ipKeyGenerator)(req.ip),
});
app.use(limiter);
// Health and meta endpoints
app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
});
app.get('/api/_meta', (_req, res) => {
    res.json({
        name: 'HelpDesk Mini',
        version: '1.0.0',
        auth: { header: 'X-User-Id', info: 'Use /api/users to pick an id' },
        rate_limit_per_min: 60,
    });
});
// Error format helper
function errorResponse(code, message, field) {
    return { error: { code, field, message } };
}
const crypto_1 = require("crypto");
const users = {};
const tickets = {};
// Seed few users
function seedUsers() {
    const a = { id: (0, crypto_1.randomUUID)(), name: 'Alice User', role: 'user' };
    const b = { id: (0, crypto_1.randomUUID)(), name: 'Bob Agent', role: 'agent' };
    const c = { id: (0, crypto_1.randomUUID)(), name: 'Avery Admin', role: 'admin' };
    users[a.id] = a;
    users[b.id] = b;
    users[c.id] = c;
}
seedUsers();
// Public helper: list users for testing
app.get('/api/users', (_req, res) => {
    res.json({ users: Object.values(users) });
});
// Trivial auth via header X-User-Id
function auth(req, res, next) {
    const userId = req.header('X-User-Id');
    if (!userId || !users[userId]) {
        return res.status(401).json(errorResponse('UNAUTHENTICATED', 'Provide X-User-Id'));
    }
    req.user = users[userId];
    next();
}
app.use(auth);
// SLA calculation: based on priority
function computeSlaDueAt(createdAt, priority) {
    const hours = priority === 'high' ? 4 : priority === 'medium' ? 24 : 72;
    return createdAt + hours * 60 * 60 * 1000;
}
// POST /api/tickets (idempotent)
const idempotencyCache = new Map();
app.post('/api/tickets', (req, res) => {
    const key = req.header('Idempotency-Key');
    if (!key)
        return res.status(400).json(errorResponse('FIELD_REQUIRED', 'Idempotency-Key required', 'Idempotency-Key'));
    if (idempotencyCache.has(key))
        return res.json(idempotencyCache.get(key));
    const { title, description, priority } = req.body || {};
    if (!title)
        return res.status(400).json(errorResponse('FIELD_REQUIRED', 'title required', 'title'));
    const now = Date.now();
    const ticket = {
        id: (0, crypto_1.randomUUID)(),
        title,
        description: description || '',
        priority: priority || 'medium',
        status: 'open',
        requesterId: req.user.id,
        assigneeId: undefined,
        createdAt: now,
        updatedAt: now,
        version: 1,
        dueAt: computeSlaDueAt(now, priority || 'medium'),
        comments: [],
        timeline: [{ at: now, action: 'created', by: req.user.id, details: { title } }],
    };
    tickets[ticket.id] = ticket;
    const response = { id: ticket.id };
    idempotencyCache.set(key, response);
    res.status(201).json(response);
});
// GET /api/tickets list with search+pagination
app.get('/api/tickets', (req, res) => {
    const limit = Math.max(1, Math.min(100, parseInt(String(req.query.limit || '20'))));
    const offset = Math.max(0, parseInt(String(req.query.offset || '0')));
    const q = String(req.query.q || '').toLowerCase();
    let items = Object.values(tickets);
    if (q) {
        items = items.filter(t => t.title.toLowerCase().includes(q) ||
            t.description.toLowerCase().includes(q) ||
            (t.comments[t.comments.length - 1]?.body.toLowerCase().includes(q) ?? false));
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
app.get('/api/tickets/:id', (req, res) => {
    const t = tickets[req.params.id];
    if (!t)
        return res.status(404).json(errorResponse('NOT_FOUND'));
    const user = req.user;
    if (user.role === 'user' && t.requesterId !== user.id) {
        return res.status(403).json(errorResponse('FORBIDDEN'));
    }
    const breached = Date.now() > t.dueAt && t.status !== 'resolved' && t.status !== 'closed';
    res.json({ ...t, breached });
});
// PATCH /api/tickets/:id optimistic locking
app.patch('/api/tickets/:id', (req, res) => {
    const t = tickets[req.params.id];
    if (!t)
        return res.status(404).json(errorResponse('NOT_FOUND'));
    const version = req.body?.version;
    if (version !== t.version)
        return res.status(409).json(errorResponse('STALE_VERSION', 'Provide latest version', 'version'));
    const user = req.user;
    const allowed = ['title', 'description', 'priority', 'status', 'assigneeId'];
    const changes = {};
    for (const k of allowed) {
        if (k in (req.body || {}))
            changes[k] = req.body[k];
    }
    const now = Date.now();
    const updates = [];
    if (changes.title && changes.title !== t.title) {
        t.title = changes.title;
        updates.push('title');
    }
    if (changes.description && changes.description !== t.description) {
        t.description = changes.description;
        updates.push('description');
    }
    if (changes.priority && changes.priority !== t.priority) {
        t.priority = changes.priority;
        t.dueAt = computeSlaDueAt(t.createdAt, t.priority);
        updates.push('priority');
    }
    // RBAC restrictions
    const canManage = user.role === 'agent' || user.role === 'admin';
    if (changes.status && changes.status !== t.status) {
        if (!canManage)
            return res.status(403).json(errorResponse('FORBIDDEN', 'Only agent/admin can change status'));
        t.status = changes.status;
        updates.push('status');
    }
    if (changes.assigneeId !== undefined && changes.assigneeId !== t.assigneeId) {
        if (!canManage)
            return res.status(403).json(errorResponse('FORBIDDEN', 'Only agent/admin can assign'));
        t.assigneeId = changes.assigneeId;
        updates.push('assigneeId');
    }
    t.updatedAt = now;
    t.version += 1;
    t.timeline.push({ at: now, action: 'updated', by: user.id, details: { updates } });
    res.json({ version: t.version, updatedAt: t.updatedAt });
});
// POST /api/tickets/:id/comments
app.post('/api/tickets/:id/comments', (req, res) => {
    const t = tickets[req.params.id];
    if (!t)
        return res.status(404).json(errorResponse('NOT_FOUND'));
    const body = String(req.body?.body || '').trim();
    if (!body)
        return res.status(400).json(errorResponse('FIELD_REQUIRED', 'body required', 'body'));
    const now = Date.now();
    const user = req.user;
    // Only requester, assignee, or admin/agent can comment
    if (!(user.role === 'admin' || user.role === 'agent' || user.id === t.requesterId || user.id === t.assigneeId)) {
        return res.status(403).json(errorResponse('FORBIDDEN'));
    }
    const c = { id: (0, crypto_1.randomUUID)(), authorId: user.id, body, createdAt: now };
    t.comments.push(c);
    t.updatedAt = now;
    t.version += 1;
    t.timeline.push({ at: now, action: 'commented', by: user.id, details: { commentId: c.id } });
    res.status(201).json({ id: c.id, version: t.version });
});
// Static minimal UI
// Serve static UI
let publicDir = path_1.default.resolve(__dirname, '../public');
// Fallback when running from dist without copied assets
if (!publicDir.includes('/src/') && !publicDir.includes('src')) {
    const srcPublic = path_1.default.resolve(process.cwd(), 'src/public');
    publicDir = srcPublic;
}
app.use(express_1.default.static(publicDir));
app.get('/', (_req, res) => res.sendFile(path_1.default.join(publicDir, 'login.html')));
app.get('/tickets', (_req, res) => res.sendFile(path_1.default.join(publicDir, 'tickets.html')));
app.get('/tickets/new', (_req, res) => res.sendFile(path_1.default.join(publicDir, 'new.html')));
app.get('/tickets/:id', (_req, res) => res.sendFile(path_1.default.join(publicDir, 'ticket.html')));
// Serve hackathon.json from project root
app.get('/.well-known/hackathon.json', (_req, res) => {
    const filePath = path_1.default.resolve(process.cwd(), '.well-known/hackathon.json');
    res.sendFile(filePath);
});
// Uniform error handler
app.use((err, _req, res, _next) => {
    console.error(err);
    res.status(500).json(errorResponse('INTERNAL_ERROR'));
});
const port = process.env.PORT || 3000;
app.listen(port, () => {
    console.log(`Server listening on ${port}`);
});
