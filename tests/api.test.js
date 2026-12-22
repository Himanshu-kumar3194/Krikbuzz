'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../server/store');
const { startApp, wsClient, waitFor, sleep } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.close(); });

const FIXED = (runs_bat) => ({ legal: 1, extra_type: null, extras: 0, runs_bat, wicket: 0, wicket_kind: null });

test('GET /api/health', async () => {
  const r = await t.call('GET', '/api/health');
  assert.equal(r.status, 200); assert.deepEqual(r.body, { status: 'ok' });
});

test('auth: signup, login, duplicate, validation, bad credentials', async () => {
  const body = { email: 'Asha@Example.com', password: 'password123', name: 'Asha' };
  const s = await t.call('POST', '/api/auth/signup', { body });
  assert.equal(s.status, 201); assert.ok(s.body.token); assert.equal(s.body.user.role, 'fan'); assert.equal(s.body.user.email, 'asha@example.com');
  assert.equal(s.body.user.password_hash, undefined);
  assert.equal((await t.call('POST', '/api/auth/signup', { body })).status, 409);
  const l = await t.call('POST', '/api/auth/login', { body: { email: 'asha@example.com', password: 'password123' } });
  assert.equal(l.status, 200); assert.ok(l.body.token); assert.equal(l.body.user.name, 'Asha');
  assert.equal((await t.call('POST', '/api/auth/login', { body: { email: 'asha@example.com', password: 'wrong-pass' } })).status, 401);
  assert.equal((await t.call('POST', '/api/auth/login', { body: { email: 'nobody@example.com', password: 'whatever1' } })).status, 401);
  for (const bad of [{ email: 'nope', password: 'password123', name: 'x' }, { email: 'a@b.co', password: 'short', name: 'x' }, { email: 'a@b.co', password: 'password123', name: '' }, {}]) {
    assert.equal((await t.call('POST', '/api/auth/signup', { body: bad })).status, 400, JSON.stringify(bad));
  }
  const me = await t.call('GET', '/api/auth/me', { token: s.body.token }); assert.equal(me.body.user.name, 'Asha');
  assert.equal((await t.call('GET', '/api/auth/me', { token: 'garbage' })).status, 401);
});

test('roles are enforced on the server: signup cannot self-assign admin, /simulate is admin only', async () => {
  const r = await t.call('POST', '/api/auth/signup', { body: { email: 'sneaky@x.io', password: 'password123', name: 'S', role: 'admin' } });
  assert.equal(r.body.user.role, 'fan');
  assert.equal((await t.call('POST', '/api/matches/demo/simulate')).status, 401);
  assert.equal((await t.call('POST', '/api/matches/demo/simulate', { token: r.body.token })).status, 403);
  const adm = await t.admin();
  const ok = await t.call('POST', '/api/matches/demo/simulate', { token: adm, body: { balls: 3 } });
  assert.equal(ok.status, 200); assert.equal(ok.body.bowled, 3);
  assert.equal((await t.call('POST', '/api/matches/demo/simulate', { token: adm, body: { balls: 999 } })).status, 400);
  assert.equal((await t.call('POST', '/api/matches/nope/simulate', { token: adm })).status, 404);
  // a token for a deleted/forged identity is rejected
  const jwt = require('jsonwebtoken');
  assert.equal((await t.call('GET', '/api/auth/me', { token: jwt.sign({ sub: 1, role: 'admin' }, 'wrong-secret') })).status, 401);
});

test('matches list and ball log: sequenced, gapless, since= returns everything after', async () => {
  const m = await t.call('GET', '/api/matches');
  assert.equal(m.status, 200); assert.ok(m.body.matches.some((x) => x.id === 'demo'));
  const all = (await t.call('GET', '/api/matches/demo/balls?since=0')).body.balls;
  assert.ok(all.length >= 3);
  all.forEach((b, i) => { assert.equal(b.type, 'ball'); assert.equal(b.seq, all[0].seq + i); assert.ok(Number.isInteger(b.seq)); });
  const mid = all[1].seq;
  const rest = (await t.call('GET', `/api/matches/demo/balls?since=${mid}`)).body.balls;
  assert.deepEqual(rest.map((b) => b.seq), all.filter((b) => b.seq > mid).map((b) => b.seq));
  assert.equal((await t.call('GET', '/api/matches/demo/balls?since=abc')).status, 400);
  assert.equal((await t.call('GET', '/api/matches/nope/balls')).status, 404);
  assert.deepEqual((await t.call('GET', '/api/matches/demo/balls?since=999999')).body.balls, []);
});

test('scoreboard in the API equals an independent recount of the stored balls', async () => {
  const adm = await t.admin();
  await t.call('POST', '/api/matches/demo/simulate', { token: adm, body: { balls: 25 } });
  const st = (await t.call('GET', '/api/matches/demo')).body;
  const rows = t.app.db.prepare('SELECT * FROM balls WHERE game=? AND innings=1 ORDER BY seq').all(st.game);
  const i = st.scoreboard.innings[0];
  assert.equal(i.runs, rows.reduce((s, r) => s + r.runs, 0));
  assert.equal(i.wickets, rows.filter((r) => r.wicket).length);
  const legal = rows.filter((r) => r.legal).length;
  assert.equal(i.overs, `${Math.floor(legal / 6)}.${legal % 6}`);
  assert.equal(i.runRate, Math.round((i.runs * 6 / legal) * 100) / 100);
  assert.equal(st.lastSeq, store.lastSeq(t.app.db, 'demo'));
});

test('predictions: validation, one per over, locking, scoring 10/3/0 and the leaderboard', async () => {
  await t.call('POST', '/api/matches/demo/simulate', { token: await t.admin(), body: { restart: true } }); // fresh game
  const [a, b, c] = [await t.signup('A'), await t.signup('B'), await t.signup('C')];
  const pred = (u, body) => t.call('POST', '/api/matches/demo/predictions', { token: u.token, body });

  assert.equal((await t.call('POST', '/api/matches/demo/predictions', { body: { innings: 1, over: 0, bucket: '0-5' } })).status, 401);
  assert.equal((await pred(a, { innings: 1, over: 0, bucket: '7-9' })).status, 400);
  assert.equal((await pred(a, { innings: 3, over: 0, bucket: '0-5' })).status, 400);
  assert.equal((await pred(a, { innings: 1, over: -1, bucket: '0-5' })).status, 400);

  assert.equal((await pred(a, { innings: 1, over: 0, bucket: '11+' })).status, 201);
  assert.equal((await pred(b, { innings: 1, over: 0, bucket: '6-10' })).status, 201);
  assert.equal((await pred(c, { innings: 1, over: 0, bucket: '0-5' })).status, 201);
  const dup = await pred(a, { innings: 1, over: 0, bucket: '0-5' });
  assert.equal(dup.status, 409); assert.equal(dup.body.error, 'already_predicted');
  assert.equal((await pred(a, { innings: 1, over: 1, bucket: '0-5' })).status, 201);           // a different over is fine

  // concurrent duplicates: exactly one wins
  const d = await t.signup('D');
  const race = await Promise.all(Array.from({ length: 6 }, () => pred(d, { innings: 1, over: 2, bucket: '6-10' })));
  assert.equal(race.filter((r) => r.status === 201).length, 1);

  // Over 0 starts: predictions lock; six 2-run balls = 12 runs => bucket 11+
  store.bowlNext(t.app.db, 'demo', { delivery: FIXED(2) });
  const late = await pred(await t.signup('Late'), { innings: 1, over: 0, bucket: '11+' });
  assert.equal(late.status, 409); assert.equal(late.body.error, 'over_locked');
  for (let k = 0; k < 4; k++) store.bowlNext(t.app.db, 'demo', { delivery: FIXED(2) });
  const mine = (await t.call('GET', '/api/matches/demo/predictions/mine', { token: a.token })).body.predictions;
  assert.equal(mine.find((p) => p.over === 0).scored, false, 'not scored until the over ends');
  store.bowlNext(t.app.db, 'demo', { delivery: FIXED(2) });  // 6th legal ball ends the over

  const lb = (await t.call('GET', '/api/matches/demo/leaderboard')).body.leaderboard;
  const pts = (u) => lb.find((r) => r.userId === u.user.id);
  assert.equal(pts(a).points, 10); assert.equal(pts(a).correct, 1);
  assert.equal(pts(b).points, 3); assert.equal(pts(c).points, 0);
  assert.ok(lb.findIndex((r) => r.userId === a.user.id) < lb.findIndex((r) => r.userId === b.user.id));
  assert.equal(lb[0].rank, 1);
  // scoring is one-shot: another ball in a later over does not rescore over 0
  store.bowlNext(t.app.db, 'demo', { delivery: FIXED(6) });
  assert.equal((await t.call('GET', '/api/matches/demo/leaderboard')).body.leaderboard.find((r) => r.userId === a.user.id).points, 10);
});

test('wides do not end an over: a prediction is scored only after the 6th LEGAL ball', async () => {
  await t.call('POST', '/api/matches/demo/simulate', { token: await t.admin(), body: { restart: true } });
  const u = await t.signup('W');
  assert.equal((await t.call('POST', '/api/matches/demo/predictions', { token: u.token, body: { innings: 1, over: 0, bucket: '0-5' } })).status, 201);
  const wide = { legal: 0, extra_type: 'wide', extras: 1, runs_bat: 0, wicket: 0, wicket_kind: null };
  for (let k = 0; k < 5; k++) { store.bowlNext(t.app.db, 'demo', { delivery: FIXED(0) }); store.bowlNext(t.app.db, 'demo', { delivery: wide }); }
  let mine = (await t.call('GET', '/api/matches/demo/predictions/mine', { token: u.token })).body.predictions;
  assert.equal(mine[0].scored, false);                       // 5 legal + 5 wides: still the same over
  store.bowlNext(t.app.db, 'demo', { delivery: FIXED(0) });
  mine = (await t.call('GET', '/api/matches/demo/predictions/mine', { token: u.token })).body.predictions;
  assert.equal(mine[0].scored, true); assert.equal(mine[0].points, 10);   // 5 wides = 5 runs => 0-5, correct
});

test('chat: auth, validation, moderation 422, rate limit 5 per 10s, realtime delivery', async () => {
  const u = await t.signup('Chat');
  const post = (text, token = u.token) => t.call('POST', '/api/matches/demo/chat', { token, body: { text } });
  assert.equal((await post('hi', null)).status, 401);
  assert.equal((await post('')).status, 400);
  assert.equal((await post('x'.repeat(281))).status, 400);

  const ws = wsClient(t.port); await ws.open;
  const ok = await post('Great over!');                                   // 1
  assert.equal(ok.status, 201); assert.equal(ok.body.message.text, 'Great over!');
  const live = await waitFor(() => ws.msgs.find((m) => m.type === 'chat'), 2000);
  assert.equal(live.text, 'Great over!'); assert.equal(live.name, 'Fan Chat');

  const blocked = await post('you stupid idiot');                           // 2 (blocked messages count toward the limit)
  assert.equal(blocked.status, 422); assert.equal(blocked.body.error, 'message_blocked');
  assert.ok(!ws.msgs.some((m) => m.type === 'chat' && /idiot/.test(m.text)), 'blocked text is never broadcast');
  assert.equal((await post('msg 3')).status, 201);
  assert.equal((await post('msg 4')).status, 201);
  assert.equal((await post('msg 5')).status, 201);
  const limited = await post('msg 6');
  assert.equal(limited.status, 429); assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  const other = await t.signup('Other');
  assert.equal((await post('different user is fine', other.token)).status, 201);   // limit is per user
  const hist = (await t.call('GET', '/api/matches/demo/chat')).body.messages;
  assert.ok(hist.some((m) => m.text === 'Great over!') && !hist.some((m) => /idiot/.test(m.text)));
  ws.close();
});

test('rate limit window slides: allowed again after 10 seconds', async () => {
  const x = await startApp({ chatLimit: 5 });
  try {
    x.app.cfg.chatWindowMs = 600;                                           // shrink the window for the test
    const u = await x.signup('Slide');
    const post = () => x.call('POST', '/api/matches/demo/chat', { token: u.token, body: { text: 'hello' } });
    for (let i = 0; i < 5; i++) assert.equal((await post()).status, 201);
    assert.equal((await post()).status, 429);
    await sleep(700);
    assert.equal((await post()).status, 201);
  } finally { await x.close(); }
});

test('innings end, chase and match rollover keep seq strictly increasing', async () => {
  const x = await startApp({ overs: 1 });
  try {
    const adm = await x.admin();
    await x.call('POST', '/api/matches/demo/simulate', { token: adm, body: { balls: 60 } });
    const balls = (await x.call('GET', '/api/matches/demo/balls?since=0')).body.balls;
    balls.forEach((b, i) => assert.equal(b.seq, i + 1));
    assert.ok(new Set(balls.map((b) => b.game)).size >= 2, 'a new game started after the first finished');
    const g1 = balls.filter((b) => b.game === 1);
    assert.ok(g1.some((b) => b.score.finished && b.score.result), 'first game finished with a result');
    // summaries are generated off the hot path when each innings ends; game 1 both innings must have exactly 3 highlights
    const sums = await waitFor(() => { const r = x.app.db.prepare('SELECT * FROM summaries WHERE game=1 ORDER BY innings').all(); return r.length === 2 && r; }, 4000);
    for (const s of sums) assert.equal(JSON.parse(s.highlights).length, 3);
    const live = await x.call('GET', '/api/matches/demo/summary?innings=1');   // current game, innings 1 not finished yet or finished: never a 500
    assert.ok([200, 404].includes(live.status));
  } finally { await x.close(); }
});
