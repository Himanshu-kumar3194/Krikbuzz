'use strict';
/**
 * Pure cricket logic: scoreboard, crease rotation, delivery generation, prediction scoring.
 * No I/O in here so it is trivially unit-testable.
 *
 * Row shape (DB column names): innings, over_no (0-indexed), ball (1..6, position of the legal
 * ball being bowled), legal (0/1), batter, bowler, runs_bat, extras, extra_type
 * ('wide'|'noball'|'bye'|'legbye'|null), runs (= runs_bat + extras), wicket, wicket_kind, dismissed.
 */
const { TEAMS } = require('./teams');

const BUCKETS = ['0-5', '6-10', '11+'];
const MAX_WICKETS = 10;

const round2 = (n) => Math.round(n * 100) / 100;
/** Overs are counted in LEGAL balls only: 14 legal balls -> "2.2". */
const oversStr = (legal) => `${Math.floor(legal / 6)}.${legal % 6}`;
const runRate = (runs, legal) => (legal ? round2((runs * 6) / legal) : 0);

function bucketOf(runs) {
  return runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+';
}

/** 10 points for the right bucket, 3 for the neighbouring bucket, otherwise 0. */
function scorePrediction(predictedBucket, actualRuns) {
  const d = Math.abs(BUCKETS.indexOf(predictedBucket) - BUCKETS.indexOf(bucketOf(actualRuns)));
  return d === 0 ? 10 : d === 1 ? 3 : 0;
}

function battingTeam(innings) { return innings === 1 ? TEAMS.a : TEAMS.b; }
function fieldingTeam(innings) { return innings === 1 ? TEAMS.b : TEAMS.a; }

/**
 * Who is on strike after replaying an innings' deliveries.
 * Rules: odd completed runs swap ends; end of over swaps ends; a wicket brings in the next batter
 * at the striker's end (dismissed batter is always the striker in this simulator).
 */
function deriveCrease(inningsRows, players) {
  let striker = 0, nonStriker = 1, next = 2;
  for (const r of inningsRows) {
    const run = r.runs_bat + (r.extra_type === 'bye' || r.extra_type === 'legbye' ? r.extras : 0);
    if (run % 2 === 1) [striker, nonStriker] = [nonStriker, striker];
    if (r.wicket) striker = next++;
    if (r.legal && r.ball === 6) [striker, nonStriker] = [nonStriker, striker];
  }
  return { striker: players[striker], nonStriker: players[nonStriker], strikerIdx: striker };
}

/**
 * Full scoreboard for one game (one run of the match) from its ball rows.
 * Deterministic and side-effect free: the same rows always give the same board.
 */
function computeScoreboard(rows, match) {
  const maxBalls = match.max_overs * 6;
  const innings = [1, 2].map((n) => ({
    innings: n,
    battingTeam: n === 1 ? match.team_a : match.team_b,
    bowlingTeam: n === 1 ? match.team_b : match.team_a,
    runs: 0, wickets: 0, legalBalls: 0, extras: 0, fours: 0, sixes: 0, deliveries: 0, complete: false,
  }));
  const batters = new Map();
  const bowlers = new Map();

  for (const r of rows) {
    const i = innings[r.innings - 1];
    i.runs += r.runs;
    i.extras += r.extras;
    i.deliveries += 1;
    if (r.legal) i.legalBalls += 1;
    if (r.wicket) i.wickets += 1;
    if (r.runs_bat === 4) i.fours += 1;
    if (r.runs_bat === 6) i.sixes += 1;

    const bk = `${r.innings}|${r.batter}`;
    const b = batters.get(bk) || { name: r.batter, innings: r.innings, team: i.battingTeam, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, howOut: null };
    b.runs += r.runs_bat;
    if (r.extra_type !== 'wide') b.balls += 1; // wides are not faced
    if (r.runs_bat === 4) b.fours += 1;
    if (r.runs_bat === 6) b.sixes += 1;
    batters.set(bk, b);
    if (r.wicket && r.dismissed) {
      const dk = `${r.innings}|${r.dismissed}`;
      const d = batters.get(dk) || { name: r.dismissed, innings: r.innings, team: i.battingTeam, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, howOut: null };
      d.out = true; d.howOut = r.wicket_kind;
      batters.set(dk, d);
    }

    const wk = `${r.innings}|${r.bowler}`;
    const w = bowlers.get(wk) || { name: r.bowler, innings: r.innings, team: i.bowlingTeam, legalBalls: 0, runs: 0, wickets: 0 };
    if (r.legal) w.legalBalls += 1;
    w.runs += r.runs_bat + (r.extra_type === 'wide' || r.extra_type === 'noball' ? r.extras : 0);
    if (r.wicket && r.wicket_kind !== 'run out') w.wickets += 1;
    bowlers.set(wk, w);
  }

  const [i1, i2] = innings;
  i1.complete = i1.wickets >= MAX_WICKETS || i1.legalBalls >= maxBalls;
  const target = i1.complete ? i1.runs + 1 : null;
  i2.complete = i1.complete && (i2.wickets >= MAX_WICKETS || i2.legalBalls >= maxBalls || i2.runs >= target);
  const finished = i2.complete;
  const currentInnings = finished || i1.complete ? 2 : 1;
  const cur = innings[currentInnings - 1];

  for (const i of innings) {
    i.overs = oversStr(i.legalBalls);
    i.runRate = runRate(i.runs, i.legalBalls);
  }

  let result = null;
  if (finished) {
    if (i2.runs >= target) result = `${i2.battingTeam} won by ${MAX_WICKETS - i2.wickets} wickets`;
    else if (i2.runs === i1.runs) result = 'Match tied';
    else result = `${i1.battingTeam} won by ${i1.runs - i2.runs} runs`;
  }

  let requiredRuns = null, requiredRate = null;
  if (currentInnings === 2 && !finished) {
    requiredRuns = target - i2.runs;
    const left = maxBalls - i2.legalBalls;
    requiredRate = left > 0 ? round2((requiredRuns * 6) / left) : null;
  }

  const last = rows.length ? rows[rows.length - 1] : null;
  let nextOver = null;
  if (!finished) {
    if (!last) nextOver = { innings: 1, over: 0 };
    else if (!cur.complete && last.over_no + 1 < match.max_overs) nextOver = { innings: last.innings, over: last.over_no + 1 };
    else if (currentInnings === 2 && last.innings === 1) nextOver = { innings: 2, over: 0 };
    else if (currentInnings === 2) nextOver = null;
  }

  const overRows = last ? rows.filter((r) => r.innings === last.innings && r.over_no === last.over_no) : [];
  const currentOver = last ? { innings: last.innings, over: last.over_no, runs: overRows.reduce((s, r) => s + r.runs, 0), balls: overRows.map(ballLabel) } : null;

  const status = finished ? 'finished' : rows.length ? 'live' : 'not_started';
  const crease = !finished && !cur.complete && (rows.length || currentInnings === 1)
    ? deriveCrease(rows.filter((r) => r.innings === currentInnings), battingTeam(currentInnings).players) : null;

  return {
    status, finished, currentInnings, target, requiredRuns, requiredRate, result, nextOver,
    innings,
    batters: [...batters.values()].map((b) => ({ ...b, strikeRate: b.balls ? round2((b.runs * 100) / b.balls) : 0 })),
    bowlers: [...bowlers.values()].map((w) => ({ ...w, overs: oversStr(w.legalBalls), economy: w.legalBalls ? round2((w.runs * 6) / w.legalBalls) : 0 })),
    currentOver,
    lastBall: last ? { seq: last.seq, innings: last.innings, over: last.over_no, ball: last.ball, runs: last.runs, wicket: !!last.wicket } : null,
    crease,
  };
}

/** Short chip label for a delivery: 4, W, Wd, 1nb, 2lb ... */
function ballLabel(r) {
  if (r.wicket) return 'W';
  if (r.extra_type === 'wide') return r.extras > 1 ? `${r.extras}wd` : 'Wd';
  if (r.extra_type === 'noball') return r.runs_bat ? `${r.runs_bat}nb` : 'Nb';
  if (r.extra_type === 'bye') return `${r.extras}b`;
  if (r.extra_type === 'legbye') return `${r.extras}lb`;
  return String(r.runs_bat);
}

/** Compact snapshot stored with every ball so replay never has to recompute the scoreboard. */
function snapshot(sb, crease, innings) {
  const i = sb.innings[innings - 1];
  const bat = (name) => {
    const b = sb.batters.find((x) => x.innings === innings && x.name === name);
    return { name, runs: b ? b.runs : 0, balls: b ? b.balls : 0 };
  };
  return {
    innings, runs: i.runs, wickets: i.wickets, legalBalls: i.legalBalls, overs: i.overs, runRate: i.runRate,
    extras: i.extras, battingTeam: i.battingTeam, target: sb.target, requiredRuns: sb.requiredRuns,
    requiredRate: sb.requiredRate, complete: i.complete, finished: sb.finished, result: sb.result,
    striker: crease ? bat(crease.striker) : null,
    nonStriker: crease ? bat(crease.nonStriker) : null,
  };
}

const pick = (rng, weighted) => {
  const total = weighted.reduce((s, [, w]) => s + w, 0);
  let x = rng() * total;
  for (const [v, w] of weighted) { x -= w; if (x <= 0) return v; }
  return weighted[weighted.length - 1][0];
};

/** Random delivery outcome. Wickets never carry runs; extras follow cricket's rules. */
function generateDelivery(rng = Math.random) {
  const r = rng();
  if (r < 0.03) return { legal: 0, extra_type: 'wide', extras: 1, runs_bat: 0, wicket: 0, wicket_kind: null };
  if (r < 0.05) return { legal: 0, extra_type: 'noball', extras: 1, runs_bat: pick(rng, [[0, 5], [1, 3], [4, 2], [6, 1]]), wicket: 0, wicket_kind: null };
  if (r < 0.07) return { legal: 1, extra_type: rng() < 0.5 ? 'bye' : 'legbye', extras: pick(rng, [[1, 8], [2, 2]]), runs_bat: 0, wicket: 0, wicket_kind: null };
  if (r < 0.12) {
    return { legal: 1, extra_type: null, extras: 0, runs_bat: 0, wicket: 1,
      wicket_kind: pick(rng, [['bowled', 25], ['caught', 45], ['lbw', 15], ['stumped', 5], ['run out', 10]]) };
  }
  return { legal: 1, extra_type: null, extras: 0, wicket: 0, wicket_kind: null,
    runs_bat: pick(rng, [[0, 34], [1, 30], [2, 8], [3, 1], [4, 15], [6, 9]]) };
}

module.exports = {
  BUCKETS, MAX_WICKETS, oversStr, runRate, bucketOf, scorePrediction, deriveCrease, computeScoreboard,
  ballLabel, snapshot, generateDelivery, battingTeam, fieldingTeam, round2,
};
