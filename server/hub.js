'use strict';
/**
 * WebSocket hub.
 *
 * Delivery guarantees for a client of a match:
 *   1. On connect with ?since=N it first receives every ball with seq > N, in order, from the ring buffer
 *      (or the database when the gap is older than the ring), and only then live balls.
 *   2. Live balls that arrive while a replay is running are queued and flushed afterwards.
 *   3. Each client tracks `last`. Duplicates (seq <= last) are dropped; a gap (seq > last+1, e.g. two
 *      instances publishing out of order) is back-filled from the database before the ball is sent.
 *
 * Fan-out: a message is serialised ONCE and the same string is written to every socket.
 * Scale-out: with a Redis transport every instance publishes to / subscribes from one channel, so a ball
 * produced anywhere reaches the fans connected to every instance.
 */
const { WebSocketServer, WebSocket } = require('ws');
const store = require('./store');

const REPLAY_CHUNK = 500;
const RING_SIZE = 600;
const MAX_BUFFERED = 2 * 1024 * 1024;

class Hub {
  constructor({ db, transport = null, logger = console }) {
    this.db = db;
    this.transport = transport;
    this.log = logger;
    this.rooms = new Map();   // matchId -> Set<Client>
    this.rings = new Map();   // matchId -> ball msgs (contiguous, newest last)
    this.wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 4096 });
    this.stats = { published: 0, delivered: 0, replays: 0 };
    if (transport) transport.onMessage((matchId, str) => this._deliver(matchId, str));
    this.heartbeat = setInterval(() => this._heartbeat(), 25000);
    this.heartbeat.unref?.();
  }

  /** Attach to an http.Server: upgrades only on /ws. */
  attach(server) {
    server.on('upgrade', (req, socket, head) => {
      let url;
      try { url = new URL(req.url, 'http://x'); } catch { return socket.destroy(); }
      if (url.pathname !== '/ws') return socket.destroy();
      this.wss.handleUpgrade(req, socket, head, (ws) => this._onConnect(ws, url));
    });
  }

  _onConnect(ws, url) {
    const matchId = url.searchParams.get('matchId') || 'demo';
    const sinceRaw = url.searchParams.get('since');
    if (!store.getMatch(this.db, matchId)) return ws.close(1008, 'unknown match');
    if (sinceRaw !== null && sinceRaw !== '' && !/^\d+$/.test(sinceRaw)) return ws.close(1008, 'bad since');

    const c = { ws, matchId, last: 0, replaying: true, queue: [], alive: true };
    ws.on('pong', () => { c.alive = true; });
    ws.on('message', (d) => { if (String(d) === 'ping') ws.send('{"type":"pong"}'); });
    ws.on('close', () => this._remove(c));
    ws.on('error', () => this._remove(c));
    if (!this.rooms.has(matchId)) this.rooms.set(matchId, new Set());
    this.rooms.get(matchId).add(c);   // registered BEFORE replay so no live ball can be missed

    const latest = this._latestSeq(matchId);
    if (sinceRaw === null || sinceRaw === '') {
      c.last = latest; c.replaying = false;
    } else {
      let since = Number(sinceRaw);
      if (since > latest) { // client is ahead of the server (db reset): tell it to resync
        this._send(c, JSON.stringify({ type: 'resync', lastSeq: latest }));
        since = latest;
      }
      c.last = since;
      this.stats.replays++;
      this._replay(c);
    }
  }

  _latestSeq(matchId) {
    const ring = this.rings.get(matchId);
    if (ring && ring.length) return ring[ring.length - 1].seq;
    return store.lastSeq(this.db, matchId);
  }

  _replay(c) {
    const ring = this.rings.get(c.matchId);
    if (ring && ring.length && ring[0].seq <= c.last + 1) {
      for (const m of ring) if (m.seq > c.last) this._sendBall(c, m);
      return this._finishReplay(c);
    }
    const step = () => {
      if (c.ws.readyState !== WebSocket.OPEN) return;
      const msgs = store.ballsSince(this.db, c.matchId, c.last, REPLAY_CHUNK);
      for (const m of msgs) this._sendBall(c, m);
      if (msgs.length === REPLAY_CHUNK) return setImmediate(step);
      this._finishReplay(c);
    };
    step();
  }

  _finishReplay(c) {
    c.replaying = false;
    const q = c.queue; c.queue = [];
    for (const item of q) item.ball ? this._onLiveBall(c, item.msg) : this._send(c, item.str);
  }

  _sendBall(c, m) {
    this._send(c, JSON.stringify(m));
    c.last = m.seq;
  }

  _send(c, str) {
    const ws = c.ws;
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFERED) { ws.terminate(); return; } // slow consumer: drop, it will reconnect + replay
    ws.send(str);
    this.stats.delivered++;
  }

  _onLiveBall(c, m, str) {
    if (c.replaying) { c.queue.push({ ball: true, msg: m }); return; }
    if (m.seq <= c.last) return;
    if (m.seq > c.last + 1) { // gap: fetch what we missed (in order) from the database
      const missed = store.ballsSince(this.db, c.matchId, c.last, REPLAY_CHUNK);
      for (const x of missed) if (x.seq <= m.seq) this._sendBall(c, x);
      if (c.last >= m.seq) return;
    }
    this._send(c, str || JSON.stringify(m));
    c.last = m.seq;
  }

  /** Publish a message to every fan of the match, on every instance. */
  publish(matchId, msg) {
    const str = JSON.stringify(msg);
    this.stats.published++;
    if (this.transport) this.transport.publish(matchId, str);
    else this._deliver(matchId, str);
  }

  _deliver(matchId, str) {
    let msg;
    try { msg = JSON.parse(str); } catch { return; }
    if (msg.type === 'ball') {
      let ring = this.rings.get(matchId);
      if (!ring) this.rings.set(matchId, (ring = []));
      const lastRing = ring.length ? ring[ring.length - 1].seq : null;
      if (lastRing !== null && msg.seq !== lastRing + 1) { if (msg.seq <= lastRing) return; ring.length = 0; }
      ring.push(msg);
      if (ring.length > RING_SIZE) ring.shift();
    } else if (msg.type === 'commentary') {
      const ring = this.rings.get(matchId);
      const b = ring && ring.find((x) => x.seq === msg.seq);
      if (b) { b.commentary = msg.text; b.commentarySource = msg.source; }
    }
    const room = this.rooms.get(matchId);
    if (!room) return;
    for (const c of room) {
      if (msg.type === 'ball') this._onLiveBall(c, msg, str);
      else if (c.replaying) c.queue.push({ ball: false, str });
      else this._send(c, str);
    }
  }

  _remove(c) {
    const room = this.rooms.get(c.matchId);
    if (room) { room.delete(c); if (!room.size) this.rooms.delete(c.matchId); }
  }

  _heartbeat() {
    for (const room of this.rooms.values()) {
      for (const c of room) {
        if (!c.alive) { c.ws.terminate(); continue; }
        c.alive = false;
        try { c.ws.ping(); } catch { /* ignore */ }
      }
    }
  }

  clientCount(matchId) { return this.rooms.get(matchId)?.size || 0; }

  async close() {
    clearInterval(this.heartbeat);
    for (const room of this.rooms.values()) for (const c of room) c.ws.terminate();
    this.rooms.clear();
    await new Promise((r) => this.wss.close(r));
    if (this.transport) await this.transport.close();
  }
}

/** Redis pub/sub transport (G1). ioredis is optional: only required when REDIS_URL is set. */
function createRedisTransport(url, instanceId) {
  const Redis = require('ioredis');
  const pub = new Redis(url, { maxRetriesPerRequest: 2 });
  const sub = new Redis(url);
  const CH = 'kb:events';
  let handler = () => {};
  sub.subscribe(CH);
  sub.on('message', (_ch, raw) => {
    const i = raw.indexOf('|');
    handler(raw.slice(0, i), raw.slice(i + 1));
  });
  pub.on('error', () => {}); sub.on('error', () => {});
  return {
    instanceId,
    onMessage(fn) { handler = fn; },
    publish(matchId, str) { pub.publish(CH, `${matchId}|${str}`).catch(() => {}); },
    /** Leader lock so exactly one instance drives the simulator. */
    async acquireLeader(ttlMs) {
      const key = 'kb:sim-leader';
      const ok = await pub.set(key, instanceId, 'PX', ttlMs, 'NX');
      if (ok) return true;
      if ((await pub.get(key)) === instanceId) { await pub.pexpire(key, ttlMs); return true; }
      return false;
    },
    async close() { try { pub.disconnect(); sub.disconnect(); } catch { /* ignore */ } },
  };
}

module.exports = { Hub, createRedisTransport };
