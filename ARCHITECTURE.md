# Architecture

## Components

| Piece | File | Job |
|---|---|---|
| Scoreboard engine | `server/engine.js` | Pure functions: scoreboard from ball rows, strike rotation, delivery generator, prediction scoring. No I/O, so it is unit-tested directly. |
| Store | `server/store.js` | All atomic writes: `bowlNext`, `createPrediction`, `reserveChat`. One `BEGIN IMMEDIATE` transaction each. |
| Simulator | `server/simulator.js` | Timer that calls `bowlNext` every 2 s for match `demo`. Stateless: it re-derives the game from the DB each tick. |
| Hub | `server/hub.js` | WebSocket fan-out, replay, ring buffer, optional Redis pub/sub and leader lock. |
| AI | `server/ai.js`, `server/llm.js`, `server/moderation.js` | Commentary, innings summary, Ask the match, chat moderation. |
| API | `server/app.js` | Express routes, JWT auth, roles, validation. |
| Client | `public/` | Vanilla JS PWA: scoreboard, feed, predictions, leaderboard, chat, Ask, offline cache, push. |

## Life of one ball

1. Simulator tick (or admin `/simulate`) calls `store.bowlNext`.
2. Inside one `BEGIN IMMEDIATE` transaction: load the game's balls, compute the scoreboard, derive striker and bowler, generate the delivery, allocate `seq = MAX(seq)+1`, insert the row with a scoreboard snapshot, and if the over just ended (6th legal ball, or innings over) score every prediction for that over. If the match finished, roll to the next game.
3. After commit: give the ball an instant template commentary line, `hub.publish` it (serialised once), then queue the LLM upgrade, the wicket push, the leaderboard broadcast and, if an innings ended, the summary. None of these block step 3's broadcast.
4. Each fan's socket gets the ball (< 10 ms locally). The client drops duplicates by `seq`.

## Data model (SQLite, WAL)

`users`, `matches` (current `game` number), `balls` (PK `match_id, seq`; stores a JSON snapshot of the scoreboard after the ball), `predictions` (unique `match_id, game, user, innings, over`), `chat` (state: pending / published / blocked), `summaries`, `push_subs`, `meta`.

`seq` is global per match and keeps increasing across the looping games. `over` is 0-indexed everywhere (balls and predictions).

## Consistency decisions

- **Gapless `seq`:** allocated inside the same immediate transaction as the insert, so two processes cannot collide.
- **Prediction lock:** checked in the same transaction type as ball insertion, so an over cannot start between the check and the insert. Uniqueness is a DB constraint, so concurrent duplicates yield exactly one 201 (tested with 6 parallel requests).
- **Chat limit:** counted from the `chat` table (blocked and pending rows included) and reserved atomically before moderation runs, so it holds across instances and under parallel bursts.
- **Overs:** counted in legal balls only. Wides and no-balls add runs and keep `ball` the same.

## Realtime

Connect with `?since=N`. The client is registered first, then replayed from the ring buffer (last 600 balls) or the DB in 500-row chunks; live balls during replay are queued. Per client `last` seq gives duplicate drop and gap back-fill. Slow consumers (> 2 MB buffered) are terminated and recover by reconnecting with `since`.

With `REDIS_URL`, `publish` goes to Redis channel `kb:events` and every instance delivers to its local sockets. A Redis `SET NX PX` lock elects one simulator leader.

## AI guardrails

- Commentary: the model sees only that delivery; output is validated (numbers, stat words, other players, wicket and FOUR/SIX consistency) or discarded for the template.
- Ask the match: answers are built from SQL/engine facts. The LLM may only classify the question into a fixed intent list. Out-of-scope or unknown-player questions get a fixed refusal.
- Summary: highlights are computed; the LLM only rephrases and is rejected if it adds numbers or names.
- Moderation: local rules first (instant, cannot be bypassed by LLM failure), then an optional LLM check that fails open.
- Circuit breaker: 3 consecutive LLM failures pause calls for 30 s. Errors are visible in logs and `/api/status`.

## Known limits

SQLite shared between two instances only works on one host. Web Push delivery to a real push service is untested. See README for the 100,000-fan analysis.
