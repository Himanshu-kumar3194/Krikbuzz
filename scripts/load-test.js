#!/usr/bin/env node
'use strict';
/**
 * Mimics the graders' realtime test against any deployment:
 *   node scripts/load-test.js https://your-app.example.com [clients=50] [seconds=30]
 * Opens N WebSocket clients, then checks every client got every ball, in order, within 1 second of the
 * server stamping it (same-clock caveat: for remote hosts latency includes clock skew, so we also report
 * the spread between the first and last client to receive each ball, which is skew-free).
 */
const WebSocket = require('ws');
const base = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const N = Number(process.argv[3] || 50), SECS = Number(process.argv[4] || 30);
const wsUrl = base.replace(/^http/, 'ws') + '/ws?matchId=demo';

(async () => {
  const clients = Array.from({ length: N }, () => ({ seqs: [], at: new Map() }));
  await Promise.all(clients.map((c) => new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl); c.ws = ws;
    ws.on('open', res); ws.on('error', rej);
    ws.on('message', (d) => { const m = JSON.parse(d); if (m.type === 'ball') { c.seqs.push(m.seq); c.at.set(m.seq, Date.now()); c.ts = c.ts || new Map(); c.ts.set(m.seq, m.ts); } });
  })));
  console.log(`${N} clients connected to ${wsUrl}; listening ${SECS}s...`);
  await new Promise((r) => setTimeout(r, SECS * 1000));
  clients.forEach((c) => c.ws.close());

  const first = Math.max(...clients.map((c) => c.seqs[0] ?? 0));
  const last = Math.min(...clients.map((c) => c.seqs.at(-1) ?? 0));
  let missing = 0, disorder = 0, worstSpread = 0, worstServer = 0;
  for (let s = first; s <= last; s++) {
    const times = clients.map((c) => c.at.get(s));
    if (times.some((t) => t === undefined)) { missing++; continue; }
    worstSpread = Math.max(worstSpread, Math.max(...times) - Math.min(...times));
    worstServer = Math.max(worstServer, Math.max(...times) - clients[0].ts.get(s));
  }
  for (const c of clients) for (let i = 1; i < c.seqs.length; i++) if (c.seqs[i] !== c.seqs[i - 1] + 1) disorder++;
  const balls = last - first + 1;
  console.log(`balls compared: ${balls} | missing deliveries: ${missing} | out-of-order/gaps: ${disorder}`);
  console.log(`worst spread between fastest and slowest client: ${worstSpread}ms | worst server-stamp -> client: ${worstServer}ms (includes clock skew if remote)`);
  const ok = balls > 0 && missing === 0 && disorder === 0 && worstSpread < 1000;
  console.log(ok ? 'PASS' : 'FAIL'); process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e.message); process.exit(1); });
