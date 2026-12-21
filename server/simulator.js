'use strict';
/**
 * Ball simulator: drives the always-live `demo` match. One delivery every `ballIntervalMs` (default 2s,
 * the brief requires at most 3s), forever. When a match finishes, the next one starts on the next tick
 * (BREAK_MS defaults to 0 so the feed never goes quiet); seq keeps increasing across matches.
 *
 * Stateless by design: each tick derives the full game state from the database inside one transaction,
 * so it survives restarts and works with an admin /simulate call or a second instance bowling concurrently.
 */
const store = require('./store');

class Simulator {
  constructor({ db, matchId = 'demo', intervalMs, breakMs, isLeader = async () => true, onBowled, logger = console }) {
    Object.assign(this, { db, matchId, intervalMs, breakMs, isLeader, onBowled, log: logger });
    this.timer = null; this.running = false;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this._schedule(0);
  }

  stop() { this.running = false; clearTimeout(this.timer); }

  _schedule(ms) { if (this.running) { this.timer = setTimeout(() => this._tick(), ms); this.timer.unref?.(); } }

  async _tick() {
    const started = Date.now();
    try {
      if (await this.isLeader()) {
        const m = store.getMatch(this.db, this.matchId);
        if (m && !(m.status === 'break' && Date.now() < m.break_until)) this.bowl();
      }
    } catch (e) {
      this.log.error('[sim] tick failed:', e.message);
    }
    // Compensate for work done in the tick so the cadence stays steady.
    this._schedule(Math.max(0, this.intervalMs - (Date.now() - started)));
  }

  /** Bowl one ball now (also used by the admin endpoint). */
  bowl(opts = {}) {
    const res = store.bowlNext(this.db, this.matchId, { breakMs: this.breakMs, ...opts });
    if (res) this.onBowled(res);
    return res;
  }
}

module.exports = { Simulator };
