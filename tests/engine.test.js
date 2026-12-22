'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../server/engine');
const { row, MATCH } = require('./helpers');

test('overs count legal balls only: wides and no-balls do not advance the over', () => {
  const rows = [row({ ball: 1 }), row({ legal: 0, extra_type: 'wide', extras: 1, ball: 2 }), row({ legal: 0, extra_type: 'noball', extras: 1, ball: 2 }),
    row({ ball: 2 }), row({ ball: 3 })];
  const sb = E.computeScoreboard(rows, MATCH);
  assert.equal(sb.innings[0].legalBalls, 3);
  assert.equal(sb.innings[0].overs, '0.3');
  assert.equal(sb.innings[0].runs, 2);
});

test('oversStr and run rate are correct to the ball', () => {
  assert.equal(E.oversStr(0), '0.0'); assert.equal(E.oversStr(6), '1.0'); assert.equal(E.oversStr(14), '2.2'); assert.equal(E.oversStr(29), '4.5');
  assert.equal(E.runRate(30, 12), 15); assert.equal(E.runRate(7, 4), 10.5); assert.equal(E.runRate(0, 0), 0);
});

test('runs, wickets, extras and boundaries add up', () => {
  const rows = [row({ runs_bat: 4 }), row({ runs_bat: 6, ball: 2 }), row({ wicket: 1, wicket_kind: 'bowled', dismissed: 'A', ball: 3 }),
    row({ legal: 0, extra_type: 'wide', extras: 2, ball: 4 }), row({ extra_type: 'bye', extras: 1, ball: 4 }), row({ legal: 0, extra_type: 'noball', extras: 1, runs_bat: 4, ball: 5 })];
  const i = E.computeScoreboard(rows, MATCH).innings[0];
  assert.equal(i.runs, 4 + 6 + 2 + 1 + 5);
  assert.equal(i.wickets, 1); assert.equal(i.extras, 4); assert.equal(i.fours, 2); assert.equal(i.sixes, 1); assert.equal(i.legalBalls, 4);
});

test('batter and bowler figures: wides are not faced, byes are not charged to the bowler', () => {
  const rows = [row({ runs_bat: 2 }), row({ legal: 0, extra_type: 'wide', extras: 1 }), row({ extra_type: 'bye', extras: 4 }), row({ extra_type: 'noball', legal: 0, extras: 1, runs_bat: 1 })];
  const sb = E.computeScoreboard(rows, MATCH);
  const a = sb.batters[0]; assert.equal(a.runs, 3); assert.equal(a.balls, 3);
  const b = sb.bowlers[0]; assert.equal(b.runs, 2 + 1 + 1 + 1); assert.equal(b.legalBalls, 2);
});

test('prediction buckets and scoring: 10 exact, 3 neighbouring, 0 otherwise', () => {
  assert.equal(E.bucketOf(0), '0-5'); assert.equal(E.bucketOf(5), '0-5'); assert.equal(E.bucketOf(6), '6-10'); assert.equal(E.bucketOf(10), '6-10'); assert.equal(E.bucketOf(11), '11+');
  assert.equal(E.scorePrediction('6-10', 8), 10);
  assert.equal(E.scorePrediction('0-5', 8), 3); assert.equal(E.scorePrediction('11+', 8), 3);
  assert.equal(E.scorePrediction('0-5', 14), 0); assert.equal(E.scorePrediction('11+', 2), 0);
});

test('strike rotates on odd runs and at the end of the over; wicket brings in the next batter', () => {
  const players = ['P0', 'P1', 'P2', 'P3'];
  assert.equal(E.deriveCrease([], players).striker, 'P0');
  assert.equal(E.deriveCrease([row({ runs_bat: 1 })], players).striker, 'P1');
  assert.equal(E.deriveCrease([row({ runs_bat: 2 })], players).striker, 'P0');
  assert.equal(E.deriveCrease([row({ wicket: 1 })], players).striker, 'P2');
  const over = [1, 2, 3, 4, 5, 6].map((b) => row({ ball: b }));
  assert.equal(E.deriveCrease(over, players).striker, 'P1');
});

test('innings ends at 10 wickets or the over limit, then the chase target and result are computed', () => {
  const first = [];
  for (let k = 0; k < 30; k++) first.push(row({ ball: (k % 6) + 1, over_no: Math.floor(k / 6), runs_bat: 1 }));
  let sb = E.computeScoreboard(first, MATCH);
  assert.equal(sb.innings[0].complete, true); assert.equal(sb.target, 31); assert.equal(sb.currentInnings, 2);
  const chase = [row({ innings: 2, runs_bat: 6 })];
  sb = E.computeScoreboard([...first, ...chase], MATCH);
  assert.equal(sb.requiredRuns, 25); assert.equal(sb.finished, false);
  const win = [row({ innings: 2, runs_bat: 6 }), ...Array.from({ length: 5 }, (_, k) => row({ innings: 2, runs_bat: 6, ball: k + 2 }))];
  sb = E.computeScoreboard([...first, ...win], MATCH);
  assert.equal(sb.finished, true); assert.match(sb.result, /Blasters won by 10 wickets/);
  const allOut = Array.from({ length: 10 }, (_, k) => row({ wicket: 1, ball: (k % 6) + 1, over_no: Math.floor(k / 6) }));
  assert.equal(E.computeScoreboard(allOut, MATCH).innings[0].complete, true);
});

test('generated deliveries obey cricket rules', () => {
  let seed = 7; const rng = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let k = 0; k < 3000; k++) {
    const d = E.generateDelivery(rng);
    if (d.wicket) { assert.equal(d.runs_bat, 0); assert.ok(d.wicket_kind); }
    if (d.extra_type === 'wide' || d.extra_type === 'noball') assert.equal(d.legal, 0); else assert.equal(d.legal, 1);
    assert.ok(d.runs_bat >= 0 && d.runs_bat <= 6);
  }
});
