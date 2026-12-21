'use strict';
/**
 * All writes that must be atomic live here. Every mutation of the ball log runs inside one
 * BEGIN IMMEDIATE transaction, so two processes (or the simulator and an admin call) can never
 * produce a duplicate or skipped seq, and prediction locking cannot race with a delivery.
 */
const {
  BUCKETS, computeScoreboard, deriveCrease, snapshot, generateDelivery, scorePrediction, bucketOf,
  battingTeam, fieldingTeam,
} = require('./engine');
const { TEAMS } = require('./teams');

class HttpError extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}

function seedMatches(db, cfg) {
  const now = Date.now();
  db.prepare(`INSERT OR IGNORE INTO matches (id,name,team_a,team_b,max_overs,game,status,created_at)
              VALUES ('demo', ?, ?, ?, ?, 1, 'live', ?)`)
    .run(`${TEAMS.a.name} vs ${TEAMS.b.name}`, TEAMS.a.name, TEAMS.b.name, cfg.overs, now);
}

const getMatch = (db, id) => db.prepare('SELECT * FROM matches WHERE id=?').get(id);
const gameRows = (db, matchId, game) =>
  db.prepare('SELECT * FROM balls WHERE match_id=? AND game=? ORDER BY seq').all(matchId, game);
const lastSeq = (db, matchId) =>
  db.prepare('SELECT COALESCE(MAX(seq),0) s FROM balls WHERE match_id=?').get(matchId).s;

/** The game fans should see: the current one, or the one that just finished while the next hasn't started. */
function viewGame(db, match) {
  if (match.game > 1 && !db.prepare('SELECT 1 FROM balls WHERE match_id=? AND game=? LIMIT 1').get(match.id, match.game)) return match.game - 1;
  return match.game;
}

/** DB row -> public ball message. Used by REST, WS replay and live fan-out so they are identical. */
function rowToMsg(r) {
  return {
    type: 'ball', matchId: r.match_id, seq: r.seq, game: r.game, innings: r.innings, over: r.over_no, ball: r.ball,
    legal: !!r.legal, batter: r.batter, nonStriker: r.non_striker, bowler: r.bowler,
    runsBat: r.runs_bat, extras: r.extras, extraType: r.extra_type, runs: r.runs,
    wicket: !!r.wicket, wicketKind: r.wicket_kind, dismissed: r.dismissed,
    commentary: r.commentary, commentarySource: r.commentary_source, ts: r.ts, score: JSON.parse(r.snap),
  };
}

function ballsSince(db, matchId, since, limit) {
  return db.prepare('SELECT * FROM balls WHERE match_id=? AND seq>? ORDER BY seq LIMIT ?').all(matchId, since, limit).map(rowToMsg);
}

/**
 * Bowl one delivery (simulator tick or admin call). Atomic: reads the game, derives who is on strike,
 * inserts the ball, scores any finished over's predictions, and rolls the game over when it ends.
 * Returns everything the caller needs to fan out, or null if nothing could be bowled.
 */
function bowlNext(db, matchId, opts = {}) {
  const rng = opts.rng || Math.random;
  const now = opts.now || Date.now();
  const breakMs = opts.breakMs ?? 15000;

  return db.transaction(() => {
    const m = getMatch(db, matchId);
    if (!m) return null;
    const rows = gameRows(db, matchId, m.game);
    const sb = computeScoreboard(rows, m);
    if (sb.finished) return null;

    const inn = sb.currentInnings;
    const innRows = rows.filter((r) => r.innings === inn);
    const legalBefore = sb.innings[inn - 1].legalBalls;
    const over = Math.floor(legalBefore / 6);
    const crease = deriveCrease(innRows, battingTeam(inn).players);
    const fielders = fieldingTeam(inn).bowlers;
    const bowler = fielders[over % fielders.length];

    const d = { ...generateDelivery(rng), ...(opts.delivery || {}) };
    d.runs = d.runs_bat + d.extras;
    const row = {
      match_id: matchId, seq: lastSeq(db, matchId) + 1, game: m.game, innings: inn, over_no: over,
      ball: (legalBefore % 6) + 1, legal: d.legal, batter: crease.striker,
      non_striker: crease.nonStriker, bowler, runs_bat: d.runs_bat, extras: d.extras, extra_type: d.extra_type,
      runs: d.runs, wicket: d.wicket, wicket_kind: d.wicket_kind, dismissed: d.wicket ? crease.striker : null,
      commentary: null, commentary_source: null, ts: now,
    };

    const after = [...rows, row];
    const sb2 = computeScoreboard(after, m);
    const crease2 = sb2.crease;
    row.snap = JSON.stringify(snapshot(sb2, crease2, inn));
    db.prepare(`INSERT INTO balls (match_id,seq,game,innings,over_no,ball,legal,batter,non_striker,bowler,runs_bat,extras,
                extra_type,runs,wicket,wicket_kind,dismissed,snap,commentary,commentary_source,ts)
                VALUES (@match_id,@seq,@game,@innings,@over_no,@ball,@legal,@batter,@non_striker,@bowler,@runs_bat,@extras,
                @extra_type,@runs,@wicket,@wicket_kind,@dismissed,@snap,@commentary,@commentary_source,@ts)`).run(row);

    // An over is complete on its 6th legal ball, or when the innings ends mid-over.
    const inningsNowComplete = sb2.innings[inn - 1].complete;
    let overScored = null;
    if ((row.legal && row.ball === 6) || inningsNowComplete) {
      const overRuns = after.filter((r) => r.innings === inn && r.over_no === over).reduce((s, r) => s + r.runs, 0);
      const preds = db.prepare('SELECT id, bucket FROM predictions WHERE match_id=? AND game=? AND innings=? AND over_no=? AND scored=0')
        .all(matchId, m.game, inn, over);
      const upd = db.prepare('UPDATE predictions SET scored=1, points=? WHERE id=?');
      for (const p of preds) upd.run(scorePrediction(p.bucket, overRuns), p.id);
      overScored = { innings: inn, over, runs: overRuns, bucket: bucketOf(overRuns), predictions: preds.length };
    }

    const wasComplete = sb.innings[inn - 1].complete;
    const inningsEnded = inningsNowComplete && !wasComplete ? inn : null;
    if (sb2.finished) {
      db.prepare("UPDATE matches SET game=game+1, status='break', break_until=? WHERE id=?").run(now + breakMs, matchId);
    } else if (m.status !== 'live') {
      db.prepare("UPDATE matches SET status='live' WHERE id=?").run(matchId);
    }
    return { msg: rowToMsg(row), game: m.game, scoreboard: sb2, overScored, inningsEnded, finished: sb2.finished };
  }).immediate();
}

function setCommentary(db, matchId, seq, text, source) {
  return db.prepare('UPDATE balls SET commentary=?, commentary_source=? WHERE match_id=? AND seq=?').run(text, source, matchId, seq).changes;
}

function createPrediction(db, userId, matchId, { innings, over, bucket }) {
  return db.transaction(() => {
    const m = getMatch(db, matchId);
    if (!m) throw new HttpError(404, 'match_not_found', 'Match not found');
    const rows = gameRows(db, matchId, m.game);
    const sb = computeScoreboard(rows, m);
    const last = rows[rows.length - 1];
    const started = last && (innings < last.innings || (innings === last.innings && over <= last.over_no));
    if (started) throw new HttpError(409, 'over_locked', 'That over has already started, predictions are locked');
    if (innings === 1 && sb.innings[0].complete) throw new HttpError(409, 'over_locked', 'That innings is over');
    try {
      db.prepare('INSERT INTO predictions (match_id,game,user_id,innings,over_no,bucket,created_at) VALUES (?,?,?,?,?,?,?)')
        .run(matchId, m.game, userId, innings, over, bucket, Date.now());
    } catch (e) {
      if (String(e.code).startsWith('SQLITE_CONSTRAINT')) throw new HttpError(409, 'already_predicted', 'You already predicted this over');
      throw e;
    }
    return { matchId, game: m.game, innings, over, bucket, locked: false };
  }).immediate();
}

function myPredictions(db, userId, matchId) {
  return db.prepare(`SELECT game, innings, over_no AS over, bucket, scored, points, created_at AS createdAt
                     FROM predictions WHERE match_id=? AND user_id=? ORDER BY id DESC LIMIT 50`)
    .all(matchId, userId).map((p) => ({ ...p, scored: !!p.scored }));
}

function leaderboard(db, matchId, limit = 50) {
  const rows = db.prepare(`
    SELECT u.id AS userId, u.name, SUM(CASE WHEN p.scored=1 THEN p.points ELSE 0 END) AS points,
           COUNT(*) AS predictions, SUM(CASE WHEN p.scored=1 AND p.points=10 THEN 1 ELSE 0 END) AS correct
    FROM predictions p JOIN users u ON u.id=p.user_id
    WHERE p.match_id=? GROUP BY u.id ORDER BY points DESC, correct DESC, u.id ASC LIMIT ?`).all(matchId, limit);
  let rank = 0, prev = null;
  return rows.map((r, i) => {
    const key = `${r.points}|${r.correct}`;
    if (key !== prev) { rank = i + 1; prev = key; }
    return { rank, ...r };
  });
}

// ---- chat ---------------------------------------------------------------------------------------------------------
/** Atomically checks the 5-per-10s window and reserves a pending row (moderation runs after). */
function reserveChat(db, user, matchId, text, limit, windowMs) {
  return db.transaction(() => {
    const now = Date.now();
    const recent = db.prepare('SELECT ts FROM chat WHERE user_id=? AND ts>? ORDER BY ts ASC').all(user.id, now - windowMs);
    if (recent.length >= limit) {
      const retryMs = Math.max(0, recent[0].ts + windowMs - now);
      throw Object.assign(new HttpError(429, 'rate_limited', 'Slow down: max 5 messages per 10 seconds'), { retryAfter: Math.ceil(retryMs / 1000) || 1 });
    }
    const info = db.prepare('INSERT INTO chat (match_id,user_id,name,text,state,ts) VALUES (?,?,?,?,0,?)').run(matchId, user.id, user.name, text, now);
    return { id: Number(info.lastInsertRowid), ts: now };
  }).immediate();
}
function finishChat(db, id, blocked, reason) {
  db.prepare('UPDATE chat SET state=?, reason=? WHERE id=?').run(blocked ? 2 : 1, reason || null, id);
}
function recentChat(db, matchId, limit = 50, beforeId = null) {
  const rows = db.prepare(`SELECT id, user_id AS userId, name, text, ts FROM chat WHERE match_id=? AND state=1 ${beforeId ? 'AND id<?' : ''}
                           ORDER BY id DESC LIMIT ?`).all(...(beforeId ? [matchId, beforeId, limit] : [matchId, limit]));
  return rows.reverse();
}

module.exports = {
  HttpError, seedMatches, getMatch, gameRows, lastSeq, viewGame, rowToMsg, ballsSince, bowlNext, setCommentary,
  createPrediction, myPredictions, leaderboard, reserveChat, finishChat, recentChat, BUCKETS,
};
