'use strict';
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan','admin')),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  team_a TEXT NOT NULL,
  team_b TEXT NOT NULL,
  max_overs INTEGER NOT NULL,
  game INTEGER NOT NULL DEFAULT 1,       -- the demo match loops; each loop is a "game"
  status TEXT NOT NULL DEFAULT 'live',   -- live | break
  break_until INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- One row per delivery. seq is gapless and strictly increasing per match, across games.
CREATE TABLE IF NOT EXISTS balls (
  match_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  game INTEGER NOT NULL,
  innings INTEGER NOT NULL,
  over_no INTEGER NOT NULL,        -- 0-indexed over
  ball INTEGER NOT NULL,           -- 1..6, position of the next legal ball when bowled
  legal INTEGER NOT NULL,          -- 0 for wides / no-balls
  batter TEXT NOT NULL,
  non_striker TEXT,
  bowler TEXT NOT NULL,
  runs_bat INTEGER NOT NULL,
  extras INTEGER NOT NULL,
  extra_type TEXT,
  runs INTEGER NOT NULL,           -- runs_bat + extras
  wicket INTEGER NOT NULL,
  wicket_kind TEXT,
  dismissed TEXT,
  snap TEXT NOT NULL,              -- JSON scoreboard snapshot after this ball
  commentary TEXT,
  commentary_source TEXT,          -- 'template' | 'ai'
  ts INTEGER NOT NULL,
  PRIMARY KEY (match_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_balls_game ON balls (match_id, game, innings, over_no);

CREATE TABLE IF NOT EXISTS predictions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL,
  game INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  innings INTEGER NOT NULL,
  over_no INTEGER NOT NULL,
  bucket TEXT NOT NULL,
  scored INTEGER NOT NULL DEFAULT 0,
  points INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (match_id, game, user_id, innings, over_no)   -- one prediction per fan per over
);
CREATE INDEX IF NOT EXISTS idx_pred_over ON predictions (match_id, game, innings, over_no);

CREATE TABLE IF NOT EXISTS chat (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  state INTEGER NOT NULL DEFAULT 0,   -- 0 pending moderation, 1 published, 2 blocked
  reason TEXT,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_user ON chat (user_id, ts);
CREATE INDEX IF NOT EXISTS idx_chat_match ON chat (match_id, id);

CREATE TABLE IF NOT EXISTS summaries (
  match_id TEXT NOT NULL,
  game INTEGER NOT NULL,
  innings INTEGER NOT NULL,
  headline TEXT NOT NULL,
  highlights TEXT NOT NULL,           -- JSON array of exactly 3 strings
  source TEXT NOT NULL,               -- 'template' | 'ai'
  ts INTEGER NOT NULL,
  PRIMARY KEY (match_id, game, innings)
);

CREATE TABLE IF NOT EXISTS push_subs (
  endpoint TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');     // readers never block the writer; safe for 2 processes on one host
  db.pragma('busy_timeout = 8000');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  return db;
}

module.exports = { openDb };
