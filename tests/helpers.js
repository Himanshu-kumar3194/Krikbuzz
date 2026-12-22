'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const { createApp } = require('../server/app');

async function startApp(opts = {}) {
  const dir = opts.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'kb-'));
  const app = await createApp({ dbPath: path.join(dir, 'test.db'), simulator: false, quiet: true, llm: null, adminPassword: 'AdminPass#1', ...opts });
  const port = await app.start(0);
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, url, { token, body } = {}) => {
    const res = await fetch(base + url, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    let json = null; try { json = await res.json(); } catch { /* none */ }
    return { status: res.status, body: json, headers: res.headers };
  };
  const signup = async (n) => {
    const r = await call('POST', '/api/auth/signup', { body: { email: `u${n}-${Date.now()}@t.io`, password: 'password123', name: `Fan ${n}` } });
    return { token: r.body.token, user: r.body.user };
  };
  const admin = async () => (await call('POST', '/api/auth/login', { body: { email: 'admin@krikbuzz.live', password: 'AdminPass#1' } })).body.token;
  const close = async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { app, port, base, call, signup, admin, close, dir };
}

/** Connect a WS client that records every message with its arrival time. */
function wsClient(port, query = 'matchId=demo') {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`);
  const msgs = [];
  ws.on('message', (d) => { const m = JSON.parse(d); m._at = Date.now(); msgs.push(m); });
  const open = new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  return { ws, msgs, open, balls: () => msgs.filter((m) => m.type === 'ball'), close: () => ws.close() };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 5000, step = 20) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(step); }
  throw new Error('waitFor timed out');
}

/** Row factory for pure engine tests. */
let n = 0;
function row(o = {}) {
  const r = { seq: ++n, innings: 1, over_no: 0, ball: 1, legal: 1, batter: 'A', bowler: 'B', runs_bat: 0, extras: 0, extra_type: null, wicket: 0, wicket_kind: null, dismissed: null, ...o };
  r.runs = r.runs_bat + r.extras;
  return r;
}
const MATCH = { team_a: 'Kings', team_b: 'Blasters', max_overs: 5 };

module.exports = { startApp, wsClient, sleep, waitFor, row, MATCH };
