-- One switch per AI feature instead of the all-or-nothing API key, so the
-- expensive half can be turned off without losing the cheap half. All three
-- default on, so an existing journal keeps behaving as it did (src/ai/jobs.ts).
ALTER TABLE preferences ADD COLUMN ai_entry_titles  INTEGER NOT NULL DEFAULT 1;
ALTER TABLE preferences ADD COLUMN ai_day_summaries INTEGER NOT NULL DEFAULT 1;
ALTER TABLE preferences ADD COLUMN ai_auto_metrics  INTEGER NOT NULL DEFAULT 1;

-- A regenerate tap is the author paying on purpose, so it runs whatever the
-- three switches say. The automatic enqueue sites never set it, and the flag
-- rides on the row because the handler, not the route, decides (src/ai/worker.ts).
ALTER TABLE ai_jobs ADD COLUMN force INTEGER NOT NULL DEFAULT 0;
