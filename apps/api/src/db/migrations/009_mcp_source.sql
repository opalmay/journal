-- Entries added by an MCP client get their own source, 'mcp'. SQLite cannot
-- change a CHECK in place, so the table is rebuilt; rowids are kept because
-- the full-text index is keyed by them. migrate() turns foreign keys off for
-- this, or dropping the old table would cascade into media and record_tags.
CREATE TABLE records_new (
  id              TEXT PRIMARY KEY,
  day_date        TEXT NOT NULL REFERENCES days(date) ON DELETE CASCADE,
  timestamp       INTEGER NOT NULL,
  text            TEXT NOT NULL DEFAULT '',
  title           TEXT,
  source          TEXT NOT NULL DEFAULT 'web' CHECK (source IN ('web', 'ring', 'api', 'mcp')),
  client_name     TEXT,
  dedupe_key      TEXT UNIQUE,
  ai_generated_at INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

INSERT INTO records_new
  (rowid, id, day_date, timestamp, text, title, source, client_name, dedupe_key,
   ai_generated_at, created_at, updated_at)
SELECT rowid, id, day_date, timestamp, text, title, source, client_name, dedupe_key,
       ai_generated_at, created_at, updated_at
  FROM records;

DROP TABLE records;
ALTER TABLE records_new RENAME TO records;

CREATE INDEX records_day_idx ON records (day_date, timestamp);
CREATE INDEX records_ts_idx ON records (timestamp DESC);

CREATE TRIGGER records_fts_ai AFTER INSERT ON records BEGIN
  INSERT INTO records_fts (rowid, text, title)
  VALUES (new.rowid, new.text, coalesce(new.title, ''));
END;
CREATE TRIGGER records_fts_ad AFTER DELETE ON records BEGIN
  DELETE FROM records_fts WHERE rowid = old.rowid;
END;
CREATE TRIGGER records_fts_au AFTER UPDATE ON records BEGIN
  DELETE FROM records_fts WHERE rowid = old.rowid;
  INSERT INTO records_fts (rowid, text, title)
  VALUES (new.rowid, new.text, coalesce(new.title, ''));
END;
