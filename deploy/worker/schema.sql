-- D1 schema for client-zone events. Same fields as the local preview server (server/serve.py).
-- Append-only: "withdraw" cancels an earlier event named by ref (the Undo button).
CREATE TABLE IF NOT EXISTS events (
  id         TEXT PRIMARY KEY,
  zone       TEXT NOT NULL,
  shot       TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('approve', 'note', 'withdraw')),
  ref        TEXT,
  frame      INTEGER,
  body       TEXT,
  author     TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_zone_time ON events (zone, created_at);
