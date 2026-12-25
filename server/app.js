'use strict';
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const { openDb } = require('./db');
const store = require('./store');
const { HttpError } = store;
const { computeScoreboard, BUCKETS } = require('./engine');
const { Hub, createRedisTransport } = require('./hub');
const { Simulator } = require('./simulator');
const { createLLM, resolveConfig } = require('./llm');
const { moderate } = require('./moderation');
const ai = require('./ai');
const { createPush } = require('./push');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const cleanText = (s) => String(s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();

function loadConfig(o = {}) {
  const e = process.env;
  const num = (v, d) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);
  return {
    port: num(o.port ?? e.PORT, 3000),
    dbPath: o.dbPath ?? e.DB_PATH ?? path.join(__dirname, '..', 'data', 'krikbuzz.db'),
    ballIntervalMs: num(o.ballIntervalMs ?? e.BALL_INTERVAL_MS, 2000),
    breakMs: num(o.breakMs ?? e.BREAK_MS, 0),
    overs: num(o.overs ?? e.MATCH_OVERS, 5),
    simulator: o.simulator ?? (e.SIMULATOR !== 'off'),
    redisUrl: o.redisUrl ?? e.REDIS_URL ?? null,
    jwtSecret: o.jwtSecret ?? e.JWT_SECRET ?? null,
    adminEmail: (o.adminEmail ?? e.ADMIN_EMAIL ?? 'admin@krikbuzz.live').toLowerCase(),
    adminPassword: o.adminPassword ?? e.ADMIN_PASSWORD ?? 'KrikAdmin#2026',
    chatLimit: 5, chatWindowMs: 10000,
    llm: o.llm !== undefined ? o.llm : resolveConfig(e),
    quiet: !!o.quiet,
  };
}

async function createApp(options = {}) {
  const cfg = loadConfig(options);
  const log = cfg.quiet ? { log() {}, error() {}, warn() {} } : console;
  const instanceId = crypto.randomBytes(4).toString('hex');
  const db = openDb(cfg.dbPath);
  store.seedMatches(db, cfg);

  const meta = (k) => db.prepare('SELECT value FROM meta WHERE key=?').get(k)?.value;
  let secret = cfg.jwtSecret || meta('jwt_secret');
  if (!secret) {
    secret = crypto.randomBytes(48).toString('hex');
    db.prepare('INSERT OR IGNORE INTO meta (key,value) VALUES (?,?)').run('jwt_secret', secret);
    secret = meta('jwt_secret'); // another instance may have won the race
  }

  // Admin account (roles are never granted via signup).
  if (!db.prepare('SELECT 1 FROM users WHERE email=?').get(cfg.adminEmail)) {
    db.prepare("INSERT OR IGNORE INTO users (email,name,password_hash,role,created_at) VALUES (?,?,?,'admin',?)")
      .run(cfg.adminEmail, 'Admin', bcrypt.hashSync(cfg.adminPassword, 10), Date.now());
  }

  const transport = cfg.redisUrl ? createRedisTransport(cfg.redisUrl, instanceId) : null;
  const hub = new Hub({ db, transport, logger: log });
  const llm = createLLM(cfg.llm);
  const push = createPush(db);
  const commentary = new ai.CommentaryService({ db, llm, publish: (id, m) => hub.publish(id, m) });

  // ---------------------------------------------------------------- what happens after every delivery
  function onBowled(res) {
    const matchId = res.msg.matchId;
    const msg = commentary.prepare(res.msg);         // instant template line: the feed is never blocked by an LLM
    hub.publish(matchId, msg);                       // 1. fan out the ball immediately
    commentary.enqueue(msg);                         // 2. try to upgrade the line with the LLM, off the hot path
    if (msg.wicket) {
      push.notify({ title: 'WICKET!', body: `${msg.dismissed} out ${msg.wicketKind} (${msg.score.runs}/${msg.score.wickets})`, matchId }).catch(() => {});
    }
    if (res.overScored) {
      hub.publish(matchId, { type: 'leaderboard', over: res.overScored, leaderboard: store.leaderboard(db, matchId, 10) });
    }
    if (res.inningsEnded) {
      const match = store.getMatch(db, matchId);
      ai.buildSummary(db, llm, match, res.game, res.inningsEnded)
        .then((s) => hub.publish(matchId, { type: 'summary', ...s }))
        .catch((e) => log.error('[summary]', e.message));
    }
  }

  const isLeader = transport ? () => transport.acquireLeader(Math.max(6000, cfg.ballIntervalMs * 3)) : async () => true;
  const sim = new Simulator({ db, intervalMs: cfg.ballIntervalMs, breakMs: cfg.breakMs, isLeader, onBowled, logger: log });

  // ------------------------------------------------------------------------------------------------ express
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws: wss:; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    });
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
  app.use(express.json({ limit: '10kb' }));

  const signToken = (u) => jwt.sign({ sub: u.id, role: u.role }, secret, { expiresIn: '7d' });
  const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });

  /** Bearer auth. Role is re-read from the DB on every request, so the server is the source of truth. */
  const auth = (required = true) => (req, res, next) => {
    const h = req.get('authorization') || '';
    const m = /^Bearer\s+(.+)$/i.exec(h);
    if (!m) return required ? next(new HttpError(401, 'unauthorized', 'Missing bearer token')) : next();
    try {
      const claims = jwt.verify(m[1], secret, { algorithms: ['HS256'] });
      const u = db.prepare('SELECT id,email,name,role FROM users WHERE id=?').get(claims.sub);
      if (!u) throw new Error('no user');
      req.user = u;
      next();
    } catch { next(new HttpError(401, 'unauthorized', 'Invalid or expired token')); }
  };
  const requireAdmin = (req, res, next) => (req.user.role === 'admin' ? next() : next(new HttpError(403, 'forbidden', 'Admin only')));
  const withMatch = (req, res, next) => {
    const m = store.getMatch(db, req.params.id);
    if (!m) return next(new HttpError(404, 'match_not_found', 'Match not found'));
    req.match = m; next();
  };

  // ---- health --------------------------------------------------------------------------------------------------
  app.get('/api/health', (req, res) => res.json({ status: 'ok' }));
  app.get('/api/status', (req, res) => res.json({
    instance: instanceId, uptimeSec: Math.round(process.uptime()), wsClients: hub.clientCount('demo'), lastSeq: store.lastSeq(db, 'demo'),
    redis: !!transport, llm: llm.info(), llmStats: llm.stats(), push: push.count(), hub: hub.stats,
  }));

  // ---- auth ----------------------------------------------------------------------------------------------------
  const failed = new Map(); // email -> {n, until}: slows password guessing
  app.post('/api/auth/signup', wrap(async (req, res) => {
    const { email, password, name } = req.body || {};
    if (typeof email !== 'string' || !EMAIL_RE.test(email.trim()) || email.length > 254) throw new HttpError(400, 'invalid_email', 'A valid email is required');
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) throw new HttpError(400, 'invalid_password', 'Password must be 8 to 128 characters');
    const nm = typeof name === 'string' ? cleanText(name) : '';
    if (!nm || nm.length > 40) throw new HttpError(400, 'invalid_name', 'Name must be 1 to 40 characters');
    const em = email.trim().toLowerCase();
    if (db.prepare('SELECT 1 FROM users WHERE email=?').get(em)) throw new HttpError(409, 'email_taken', 'That email is already registered');
    const hash = await bcrypt.hash(password, 10);
    let info;
    try { info = db.prepare("INSERT INTO users (email,name,password_hash,role,created_at) VALUES (?,?,?,'fan',?)").run(em, nm, hash, Date.now()); }
    catch { throw new HttpError(409, 'email_taken', 'That email is already registered'); }
    const user = db.prepare('SELECT id,email,name,role FROM users WHERE id=?').get(info.lastInsertRowid);
    res.status(201).json({ token: signToken(user), user: publicUser(user) });
  }));

  app.post('/api/auth/login', wrap(async (req, res) => {
    const { email, password } = req.body || {};
    if (typeof email !== 'string' || typeof password !== 'string') throw new HttpError(400, 'invalid_request', 'Email and password are required');
    const em = email.trim().toLowerCase();
    const f = failed.get(em);
    if (f && f.n >= 10 && Date.now() < f.until) throw new HttpError(429, 'too_many_attempts', 'Too many failed logins, try again in a few minutes');
    const u = db.prepare('SELECT * FROM users WHERE email=?').get(em);
    // Compare against a dummy hash when the user is unknown so timing does not reveal which emails exist.
    const ok = await bcrypt.compare(password, u ? u.password_hash : '$2a$10$7EqJtq98hPqEX7fNZaFWoOa8o1f1yQY0G3m1b0kQKqz1Xx0o9v0aS');
    if (!u || !ok) {
      failed.set(em, { n: (f && Date.now() < f.until ? f.n : 0) + 1, until: Date.now() + 5 * 60000 });
      throw new HttpError(401, 'invalid_credentials', 'Incorrect email or password');
    }
    failed.delete(em);
    res.json({ token: signToken(u), user: publicUser(u) });
  }));

  app.get('/api/auth/me', auth(), (req, res) => res.json({ user: publicUser(req.user) }));

  // ---- matches & balls -----------------------------------------------------------------------------------------
  const matchCard = (m) => {
    const game = store.viewGame(db, m);
    const sb = computeScoreboard(store.gameRows(db, m.id, game), m);
    const cur = sb.innings[sb.currentInnings - 1];
    return { id: m.id, name: m.name, teamA: m.team_a, teamB: m.team_b, maxOvers: m.max_overs, status: m.status, game,
      lastSeq: store.lastSeq(db, m.id), score: { team: cur.battingTeam, innings: sb.currentInnings, runs: cur.runs, wickets: cur.wickets, overs: cur.overs, runRate: cur.runRate, result: sb.result } };
  };
  app.get('/api/matches', (req, res) => res.json({ matches: db.prepare('SELECT * FROM matches ORDER BY created_at').all().map(matchCard) }));

  app.get('/api/matches/:id', withMatch, (req, res) => {
    const m = req.match;
    const game = store.viewGame(db, m);
    const rows = store.gameRows(db, m.id, game);
    const sb = computeScoreboard(rows, m);
    let previous = null;
    if (game === m.game && m.game > 1) {
      const psb = computeScoreboard(store.gameRows(db, m.id, m.game - 1), m);
      previous = { game: m.game - 1, result: psb.result, innings: psb.innings.map((i) => ({ team: i.battingTeam, runs: i.runs, wickets: i.wickets, overs: i.overs })) };
    }
    const summaries = [1, 2].map((i) => ai.getSummary(db, m.id, game, i)).filter(Boolean);
    res.json({
      match: matchCard(m), game, scoreboard: sb, previous, summaries,
      nextOver: game === m.game ? sb.nextOver : { innings: 1, over: 0 }, predictionGame: m.game,
      recentBalls: rows.slice(-40).map(store.rowToMsg), lastSeq: store.lastSeq(db, m.id), buckets: BUCKETS,
    });
  });

  app.get('/api/matches/:id/balls', withMatch, (req, res) => {
    const raw = req.query.since;
    if (raw !== undefined && !/^\d+$/.test(String(raw))) throw new HttpError(400, 'invalid_since', '"since" must be a non-negative integer');
    const since = raw === undefined ? 0 : Number(raw);
    const limit = Math.min(Number(req.query.limit) > 0 ? Number(req.query.limit) : 50000, 50000);
    const balls = store.ballsSince(db, req.match.id, since, limit + 1);
    const hasMore = balls.length > limit;
    if (hasMore) balls.pop();
    res.json({ balls, lastSeq: balls.length ? balls[balls.length - 1].seq : since, hasMore });
  });

  app.get('/api/matches/:id/summary', withMatch, (req, res) => {
    const game = store.viewGame(db, req.match);
    const innings = Number(req.query.innings) === 2 ? 2 : 1;
    const s = ai.getSummary(db, req.match.id, game, innings);
    if (s) return res.json(s);
    const sb = computeScoreboard(store.gameRows(db, req.match.id, game), req.match);
    if (!sb.innings[innings - 1].complete) throw new HttpError(404, 'summary_not_ready', 'That innings has not finished yet');
    const t = ai.templateSummary(store.gameRows(db, req.match.id, game), req.match, innings);
    res.json({ matchId: req.match.id, game, innings, ...t, source: 'template' });
  });

  // ---- predictions ---------------------------------------------------------------------------------------------
  app.post('/api/matches/:id/predictions', auth(), withMatch, (req, res) => {
    const { innings, over, bucket } = req.body || {};
    if (!Number.isInteger(innings) || innings < 1 || innings > 2) throw new HttpError(400, 'invalid_innings', 'innings must be 1 or 2');
    if (!Number.isInteger(over) || over < 0 || over >= req.match.max_overs) throw new HttpError(400, 'invalid_over', `over must be an integer from 0 to ${req.match.max_overs - 1}`);
    if (!BUCKETS.includes(bucket)) throw new HttpError(400, 'invalid_bucket', `bucket must be one of ${BUCKETS.join(', ')}`);
    res.status(201).json({ prediction: store.createPrediction(db, req.user.id, req.match.id, { innings, over, bucket }) });
  });
  app.get('/api/matches/:id/predictions/mine', auth(), withMatch, (req, res) =>
    res.json({ predictions: store.myPredictions(db, req.user.id, req.match.id) }));
  app.get('/api/matches/:id/leaderboard', withMatch, (req, res) =>
    res.json({ leaderboard: store.leaderboard(db, req.match.id, Math.min(Number(req.query.limit) || 50, 200)) }));

  // ---- chat ----------------------------------------------------------------------------------------------------
  app.get('/api/matches/:id/chat', withMatch, (req, res) =>
    res.json({ messages: store.recentChat(db, req.match.id, Math.min(Number(req.query.limit) || 50, 100), Number(req.query.before) || null) }));

  app.post('/api/matches/:id/chat', auth(), withMatch, wrap(async (req, res) => {
    const raw = req.body && req.body.text;
    if (typeof raw !== 'string') throw new HttpError(400, 'invalid_text', 'text is required');
    const text = cleanText(raw);
    if (!text || text.length > 280) throw new HttpError(400, 'invalid_text', 'Message must be 1 to 280 characters');
    let slot;
    try { slot = store.reserveChat(db, req.user, req.match.id, text, cfg.chatLimit, cfg.chatWindowMs); }
    catch (e) { if (e.retryAfter) res.set('Retry-After', String(e.retryAfter)); throw e; }
    const verdict = await moderate(text, llm);
    store.finishChat(db, slot.id, verdict.blocked, verdict.reason);
    if (verdict.blocked) throw Object.assign(new HttpError(422, 'message_blocked', 'Your message was blocked by moderation'), { extra: { reason: verdict.reason } });
    const message = { id: slot.id, userId: req.user.id, name: req.user.name, text, ts: slot.ts };
    hub.publish(req.match.id, { type: 'chat', ...message });
    res.status(201).json({ message });
  }));

  // ---- ask the match -------------------------------------------------------------------------------------------
  const askHits = new Map();
  app.post('/api/matches/:id/ask', auth(), withMatch, wrap(async (req, res) => {
    const q = req.body && req.body.question;
    if (typeof q !== 'string' || cleanText(q).length < 2 || q.length > 300) throw new HttpError(400, 'invalid_question', 'question must be 2 to 300 characters');
    const now = Date.now();
    const hits = (askHits.get(req.user.id) || []).filter((t) => now - t < 60000);
    if (hits.length >= 12) { res.set('Retry-After', '10'); throw new HttpError(429, 'rate_limited', 'Too many questions, try again shortly'); }
    hits.push(now); askHits.set(req.user.id, hits);
    const out = await ai.askMatch(db, llm, req.match, cleanText(q));
    res.json(out);
  }));

  // ---- admin ---------------------------------------------------------------------------------------------------
  app.post('/api/matches/:id/simulate', auth(), requireAdmin, withMatch, (req, res) => {
    if (req.match.id !== 'demo') throw new HttpError(400, 'not_simulated', 'Only the demo match is simulated');
    const body = req.body || {};
    if (body.restart === true) db.prepare("UPDATE matches SET game=game+1, status='live', break_until=0 WHERE id=?").run(req.match.id);
    const n = body.balls === undefined ? (body.restart ? 0 : 1) : body.balls;
    if (!Number.isInteger(n) || n < 0 || n > 60) throw new HttpError(400, 'invalid_balls', 'balls must be an integer from 0 to 60');
    let bowled = 0;
    for (let i = 0; i < n; i++) { if (!sim.bowl()) break; bowled++; }
    res.json({ bowled, lastSeq: store.lastSeq(db, req.match.id) });
  });

  // ---- push (bonus) --------------------------------------------------------------------------------------------
  app.get('/api/push/key', (req, res) => res.json({ publicKey: push.publicKey }));
  app.post('/api/push/subscribe', (req, res) => {
    if (!push.subscribe(req.body)) throw new HttpError(400, 'invalid_subscription', 'Invalid push subscription');
    res.status(201).json({ ok: true });
  });
  app.post('/api/push/unsubscribe', (req, res) => { if (req.body && typeof req.body.endpoint === 'string') push.unsubscribe(req.body.endpoint); res.json({ ok: true }); });

  // ---- static client -------------------------------------------------------------------------------------------
  const pub = path.join(__dirname, '..', 'public');
  app.get('/sw.js', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(pub, 'sw.js')); });
  app.use(express.static(pub, { maxAge: '5m', setHeaders: (res, p) => { if (p.endsWith('.html')) res.set('Cache-Control', 'no-cache'); } }));

  app.use('/api', (req, res) => res.status(404).json({ error: 'not_found', message: 'No such endpoint' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.code, message: err.message, ...(err.extra || {}) });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_json', message: 'Body must be valid JSON' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'too_large', message: 'Body too large' });
    log.error('[error]', err);
    res.status(500).json({ error: 'internal_error', message: 'Something went wrong' });
  });

  const server = http.createServer(app);
  hub.attach(server);

  const ctl = {
    app, server, db, hub, sim, llm, push, cfg, instanceId,
    async start(port = cfg.port) {
      await new Promise((r) => server.listen(port, r));
      if (cfg.simulator) sim.start();
      return server.address().port;
    },
    async close() {
      sim.stop();
      await hub.close();
      await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
      db.close();
    },
  };
  return ctl;
}

module.exports = { createApp, loadConfig };
