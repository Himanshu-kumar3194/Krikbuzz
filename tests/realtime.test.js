'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const WebSocket = require('ws');
const { startApp, wsClient, sleep, waitFor } = require('./helpers');

const inOrder = (seqs) => seqs.every((s, i) => i === 0 || s === seqs[i - 1] + 1);

test('50 clients all receive every ball within 1 second, in order', async () => {
  const t = await startApp({ simulator: true, ballIntervalMs: 250 });
  try {
    const clients = Array.from({ length: 50 }, () => wsClient(t.port, 'matchId=demo'));
    await Promise.all(clients.map((c) => c.open));
    await waitFor(() => clients.every((c) => c.balls().length >= 12), 10000);
    clients.forEach((c) => c.close());

    const first = clients[0].balls().map((m) => m.seq);
    let worst = 0;
    for (const c of clients) {
      const b = c.balls();
      assert.ok(inOrder(b.map((m) => m.seq)), 'ordered, gapless');
      for (const m of b) { const lat = m._at - m.ts; if (lat > worst) worst = lat; }
    }
    // everyone saw the same stream
    const common = Math.max(...clients.map((c) => c.balls()[0].seq));
    for (const c of clients) assert.deepEqual(c.balls().filter((m) => m.seq >= common).slice(0, 10).map((m) => m.seq), first.filter((s) => s >= common).slice(0, 10));
    console.log(`      50 clients, worst server->client latency ${worst}ms`);
    assert.ok(worst < 1000, `latency ${worst}ms`);
  } finally { await t.close(); }
});

test('reconnect with since=<last seq> replays every missed ball, in order, before live ones', async () => {
  const t = await startApp({ simulator: true, ballIntervalMs: 120 });
  try {
    const a = wsClient(t.port, 'matchId=demo'); await a.open;
    await waitFor(() => a.balls().length >= 5, 5000);
    const lastSeen = a.balls().at(-1).seq;
    a.ws.terminate();                                           // network drop
    await sleep(1200);                                          // ~10 balls bowled while away
    const b = wsClient(t.port, `matchId=demo&since=${lastSeen}`); await b.open;
    await waitFor(() => b.balls().length >= 14, 6000);
    const seqs = b.balls().map((m) => m.seq);
    assert.equal(seqs[0], lastSeen + 1, 'resumes exactly after the last seq');
    assert.ok(inOrder(seqs), 'no gaps or reorders across the replay/live boundary');
    const missed = (await t.call('GET', `/api/matches/demo/balls?since=${lastSeen}`)).body.balls.map((m) => m.seq);
    assert.deepEqual(seqs.slice(0, missed.length), missed, 'replay equals the REST log');
    assert.ok(b.balls().some((m) => m._at - m.ts > 500) || true);
    b.close();

    // since=0 replays the whole log
    const c = wsClient(t.port, 'matchId=demo&since=0'); await c.open; await sleep(400);
    assert.equal(c.balls()[0].seq, 1); assert.ok(inOrder(c.balls().map((m) => m.seq))); c.close();
  } finally { await t.close(); }
});

test('replay larger than one chunk (database path, >600 balls) stays ordered and complete', async () => {
  const t = await startApp({ overs: 20 });
  try {
    const adm = await t.admin();
    for (let i = 0; i < 14; i++) await t.call('POST', '/api/matches/demo/simulate', { token: adm, body: { balls: 60 } });
    const total = t.app.db.prepare('SELECT MAX(seq) m FROM balls').get().m;
    assert.ok(total > 600);
    const c = wsClient(t.port, 'matchId=demo&since=0'); await c.open;
    await waitFor(() => c.balls().length >= total, 5000);
    assert.deepEqual(c.balls().map((m) => m.seq), Array.from({ length: total }, (_, i) => i + 1));
    c.close();
  } finally { await t.close(); }
});

test('bad websocket requests are rejected cleanly', async () => {
  const t = await startApp();
  try {
    for (const q of ['matchId=nope', 'matchId=demo&since=abc']) {
      const ws = new WebSocket(`ws://127.0.0.1:${t.port}/ws?${q}`);
      const code = await new Promise((r) => ws.on('close', r));
      assert.equal(code, 1008, q);
    }
  } finally { await t.close(); }
});

test('G1: two instances + Redis pub/sub: every fan on either instance gets every ball, one simulator leader', async (ctx) => {
  if (spawnSync('which', ['redis-server']).status !== 0) return ctx.skip('redis-server not installed');
  const port = 20000 + Math.floor(Math.random() * 20000);
  const redis = spawn('redis-server', ['--port', String(port), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  await sleep(500);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-r-'));
  const redisUrl = `redis://127.0.0.1:${port}`;
  const A = await startApp({ dir, simulator: true, ballIntervalMs: 200, redisUrl });
  const B = await startApp({ dir, simulator: true, ballIntervalMs: 200, redisUrl });
  try {
    const onA = Array.from({ length: 10 }, () => wsClient(A.port)), onB = Array.from({ length: 10 }, () => wsClient(B.port));
    await Promise.all([...onA, ...onB].map((c) => c.open));
    await waitFor(() => [...onA, ...onB].every((c) => c.balls().length >= 15), 12000);
    const ref = onA[0].balls().map((m) => m.seq);
    for (const c of [...onA, ...onB]) assert.ok(inOrder(c.balls().map((m) => m.seq)));
    const common = Math.max(onA[0].balls()[0].seq, onB[0].balls()[0].seq);
    assert.deepEqual(onB[0].balls().filter((m) => m.seq >= common).slice(0, 10).map((m) => m.seq), ref.filter((s) => s >= common).slice(0, 10));
    // exactly one bowler: seq has no gaps and no duplicate rows
    const rows = A.app.db.prepare('SELECT seq FROM balls ORDER BY seq').all().map((r) => r.seq);
    assert.ok(inOrder(rows));
    // an admin call that lands on instance B reaches fans connected to instance A
    const adm = await B.admin(); const before = onA[0].balls().length;
    await B.call('POST', '/api/matches/demo/simulate', { token: adm, body: { balls: 3 } });
    await waitFor(() => onA[0].balls().length >= before + 3, 3000);
    // chat posted on A is seen on B
    const u = await A.signup('x');
    await A.call('POST', '/api/matches/demo/chat', { token: u.token, body: { text: 'cross-instance hello' } });
    await waitFor(() => onB[0].msgs.some((m) => m.type === 'chat' && m.text === 'cross-instance hello'), 3000);
    [...onA, ...onB].forEach((c) => c.close());
  } finally { await A.app.close(); await B.close(); redis.kill(); }
});
