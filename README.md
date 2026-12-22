# Krikbuzz Live

A real-time cricket match centre. A ball simulator drives an always-live match (`demo`), every delivery is stored with a sequence number and fanned out over WebSockets, and fans get a live scoreboard, ball-by-ball AI commentary, over predictions with a leaderboard, moderated chat, and "Ask the match".

**Stack:** Node 22, Express, `ws`, SQLite (better-sqlite3, WAL), optional Redis pub/sub, vanilla-JS PWA (no build step). LLM: Gemini, Groq, OpenRouter or any OpenAI-compatible endpoint, all optional.

```
                 ┌────────────────────────────── instance (N of them) ───────────────────────────────┐
 Simulator ──►   │  store.bowlNext()  one BEGIN IMMEDIATE tx: derive state → insert ball (seq) → score │
 (leader only)   │        │                              predictions → roll game over                   │
 admin /simulate │        ▼ after commit                                                                │
                 │  commentary.prepare() (instant template) ─► Hub.publish ──► Redis "kb:events" ◄─┐    │
 Fans ◄── WS ────│  Hub: ring buffer + DB replay, per-client last-seq, gap backfill   ◄────────────┘    │
 Fans ──► REST ──│  auth · matches · balls?since · predictions · leaderboard · chat · ask · summary     │
                 │        └► LLM (commentary upgrade, summary, moderation, intent) — off the hot path   │
                 └───────────────────────────────────────┬──────────────────────────────────────────────┘
                                                         ▼
                                            SQLite (users, balls, predictions, chat, summaries)
```

## Run it

```bash
npm install
npm start                      # http://localhost:3000  (simulator starts automatically)
npm test                       # 33 tests: unit + contract + realtime + 2-instance Redis
node scripts/load-test.js http://localhost:3000 50 30   # 50 WebSocket clients against any deployment
docker compose up --build      # 2 app instances + Redis + nginx on :8080
```

Copy `.env.example` for configuration. With no LLM key everything works using deterministic fallbacks (labelled `source: "template"`).

**Admin account** (roles are never grantable through signup): `admin@krikbuzz.live` / `KrikAdmin#2026`. Override with `ADMIN_EMAIL` / `ADMIN_PASSWORD`, and do so in production.

## API contract

| Endpoint | Notes |
|---|---|
| `GET /api/health` | `{ "status": "ok" }` |
| `POST /api/auth/signup`, `/login` | `{ token, user }`, Bearer JWT (HS256, 7d). Role is re-read from the DB on every request. |
| `GET /api/matches` | `{ matches: [...] }` |
| `GET /api/matches/:id` | Full state: scoreboard, batters, bowlers, recent balls, `nextOver`, summaries |
| `GET /api/matches/:id/balls?since=<seq>` | `{ balls, lastSeq, hasMore }`: every ball after `seq`, ordered |
| `WS /ws?matchId=<id>&since=<seq>` | Ball messages: `{ "type":"ball", "seq":n, ... }`. Other types: `commentary`, `chat`, `leaderboard`, `summary`, `resync` |
| `POST /api/matches/:id/predictions` | `{innings, over, bucket}`; `bucket` ∈ `0-5`, `6-10`, `11+`. **`over` is 0-indexed, the same number as `ball.over`.** 409 `over_locked` / `already_predicted` |
| `GET /api/matches/:id/leaderboard` | `{ leaderboard: [{rank, userId, name, points, predictions, correct}] }` |
| `POST /api/matches/:id/chat` | `{text}` → 201, or 422 `message_blocked`, or 429 (+`Retry-After`) |
| `POST /api/matches/:id/ask` | `{question}` → `{ answer, refused, intent }` |
| `POST /api/matches/:id/simulate` | **Admin only** (401/403 otherwise). `{balls: 0-60}` or `{restart: true}` |
| `GET /api/matches/:id/summary?innings=` | AI innings summary, 3 highlights |

A ball message carries: `seq, game, innings, over, ball, legal, batter, nonStriker, bowler, runsBat, extras, extraType, runs, wicket, wicketKind, dismissed, commentary, commentarySource, ts` and `score` (a snapshot of runs/wickets/overs/run rate/target/striker/non-striker after that ball).

The simulator bowls one delivery every 2 s (`BALL_INTERVAL_MS`, must be ≤ 3000), forever: a match is 2 innings × 5 overs, then the next match starts immediately. `seq` keeps increasing across matches. Predictions and the leaderboard carry across matches.

## Requirement map

| | Where |
|---|---|
| M1 Auth & roles | `server/app.js` (bcrypt, JWT, `requireAdmin`, per-email login throttle, constant-time unknown-user path) |
| M2 Live feed | `server/store.js#bowlNext`, `server/engine.js#computeScoreboard`. Overs count **legal balls only**. Tested against an independent recount. |
| M3 Realtime | `server/hub.js` |
| M4 Predictions | `store.createPrediction` (locks in the same transaction that inserts balls; unique `(game,user,innings,over)`), scoring inside `bowlNext` |
| M5 Chat | `store.reserveChat` (5 per 10 s, atomic, shared across instances because it lives in the DB), `server/moderation.js` |
| M6 AI | `server/ai.js` |
| M7 Quality | `public/`: ARIA tabs with arrow keys, live regions, skip link, focus rings, loading/empty/error/offline states, dark mode, reduced motion, 44 px targets |
| G1 | `REDIS_URL`: Redis pub/sub + leader lock; tested with two real instances |
| G2 | Summary with exactly 3 highlights when an innings ends |
| Bonus | Web Push for wickets (VAPID), PWA with offline scorecard, voice Ask (Web Speech API) |

## Walkthrough answers

### How does a reconnecting fan get the missed balls?
The client keeps the highest `seq` it has seen and reconnects to `/ws?matchId=demo&since=<seq>`. On connect the hub:
1. registers the client **before** replaying, so no live ball can slip between "replay finished" and "live started";
2. replays every ball with `seq > since`, in order, from an in-memory ring buffer of the last 600 balls, or from the database in 500-row chunks when the gap is older;
3. queues any live ball that arrives mid-replay and flushes it afterwards;
4. keeps a per-client `last` seq: duplicates are dropped, and if a ball arrives with a gap (for example two instances publishing out of order) the hub back-fills the gap from the database before sending it.

`seq` is allocated inside one `BEGIN IMMEDIATE` transaction (`MAX(seq)+1`), so it is gapless even with two processes. `GET /balls?since=` uses the same query, and a test asserts that WS replay equals the REST log. If the client is ahead of the server (DB reset) it receives `resync` and reloads state.

### How do you stop the AI inventing stats?
The model is never the source of a number.
- **Ask the match:** the answer is *assembled from facts we query from our own tables*. The model, if configured, may only classify a paraphrased question into a fixed intent list. It never writes the answer. Unknown players ("How many runs did Kohli score?"), predictions, weather, other matches and prompt-injection attempts are refused with a fixed message. An unseen number cannot appear because there is no free-text generation path.
- **Commentary:** the model sees one delivery's JSON only. Its line is then validated: any number not in that ball, stat words (fifty, maiden, average…), another player's name, a wicket claim on a non-wicket, or "FOUR/SIX" that doesn't match the runs gets the line **discarded** and the template kept. Every ball already has a valid template line before the LLM is even called.
- **Summary:** highlights are computed from stored balls; the LLM may only rephrase them and is rejected if it adds a number or name that wasn't in the facts.
- Tests feed a mock LLM that hallucinates ("87 not out", "500 runs") and assert it never reaches the database.

AI never blocks the live feed: the ball is committed and broadcast first, the LLM runs afterwards in a bounded queue (3 concurrent, newest-first, 3.5 s timeout) behind a circuit breaker.

### What breaks first at 100,000 fans?
Honest ranking for this build:
1. **One Node process doing the fan-out.** 100k sockets × one ball per 2 s is 50k writes/s, and a single event loop (plus file descriptors and ~1–2 GB of socket memory) saturates first. Already mitigated: each ball is serialised once and the same string is written to every socket, there are no per-client DB reads on the hot path, and the hub scales horizontally with Redis (tested with 2 instances). Next: 20–50 stateless WS instances behind a load balancer, with fan-out batched by room.
2. **Reconnect storms.** A network blip or deploy makes 100k clients reconnect and replay at once. The ring buffer serves the common case from memory (no DB), but clients with old `since` values hit the database. Fix: jittered backoff (already in the client), cap replay and send a snapshot instead, and serve `GET /balls?since=` from a CDN with 1 s TTL (the response is immutable per `since`).
3. **`GET /api/matches/:id` polling and SQLite.** SQLite handles one writer (the ball) comfortably, but two instances share a file only on one host. For real scale: Postgres (balls, users, predictions) with read replicas, and Redis for the ring buffer and counters.
4. **LLM rate limits.** Cost is per ball, not per fan (commentary is generated once and broadcast), so it does not grow with fans. Ask-the-match is per fan, so it needs per-user limits (12/min implemented) and a cache of answers keyed by intent and `seq`.
5. **Chat.** Every message fans out to every fan. At this size, shard chat into rooms and sample the stream shown to each fan.

## Design notes and trade-offs
- **Stateless simulator:** each tick derives batters, bowler and strike from the stored balls inside the transaction. It survives restarts, and the admin endpoint or a second instance can bowl safely.
- **Chat rate limit in the database:** counted from rows (including blocked and pending ones), reserved atomically *before* moderation runs, so parallel bursts can't exceed 5 per 10 s.
- **Moderation:** instant local rules (leetspeak, spacing and repeated-letter evasion; English + Hinglish) then an optional LLM check; the LLM check fails open on timeout, the rules never do.
- **Security:** bcrypt, HS256 pinned, role read from DB, CSP (`script-src 'self'`), no `innerHTML` on user text, body size limit, input validation everywhere.

## Known limits (please read)
- **Not deployed from this environment.** You need to host it to get a live link (Dockerfile + `render.yaml` provided; use an always-on plan, since sleeping stops the simulator).
- The **LLM path is tested against a mock OpenAI-compatible server**, not a real Gemini/Groq key (none was available here). Set a key and check `/api/status` for the `llm` field.
- **Web Push** is implemented (VAPID, subscribe, send, prune) but delivery to a real browser push service was not testable here. In-page wicket notifications use the Notification API.
- Two instances share SQLite via a volume on **one host**; multi-host needs Postgres.
- Voice Ask depends on the browser's Web Speech API (Chrome/Edge/Safari).
