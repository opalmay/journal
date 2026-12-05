import type { Db } from "../db/index.js";
import { randomUUID } from "../ids.js";
import { getPreferences } from "../db/repo.js";

export type JobKind = "record_title" | "day_summary";

export interface JobRow {
  id: string;
  kind: JobKind;
  target_id: string;
  status: "pending" | "running" | "done" | "failed";
  run_after: number;
  attempts: number;
  /** 1 when the author asked for this run by hand; the switches don't apply. */
  force: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export const MAX_ATTEMPTS = 5;
/** Records keep arriving in bursts; wait this long before summarizing a day. */
export const DAY_SUMMARY_DEBOUNCE_MS = 5 * 60_000;

/**
 * Queues a job, coalescing with any job already live for the same target.
 * A conflicting job that is mid-flight is pushed back to `pending`, which the
 * worker's conditional completion update respects — so the newer data wins.
 *
 * `force` survives that coalescing: asking for a summary by hand and then
 * editing an entry on the same day inside the debounce window must not quietly
 * cancel the run that was asked for.
 */
export function enqueue(
  db: Db,
  kind: JobKind,
  targetId: string,
  delayMs = 0,
  force = false,
): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO ai_jobs (id, kind, target_id, status, run_after, attempts, force, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', ?, 0, ?, ?, ?)
     ON CONFLICT (kind, target_id) WHERE status IN ('pending', 'running')
     DO UPDATE SET run_after = excluded.run_after, status = 'pending',
                   force = max(ai_jobs.force, excluded.force),
                   updated_at = excluded.updated_at`,
  ).run(randomUUID(), kind, targetId, now + delayMs, force ? 1 : 0, now, now);
}

/**
 * The AI switches are checked here rather than at the call sites, so every
 * automatic trigger — records, the ring webhook, re-homing — inherits them and
 * only the regenerate routes pass `force`.
 */
export function enqueueRecordTitle(db: Db, recordId: string, force = false): void {
  if (!force && !getPreferences(db).aiEntryTitles) return;
  enqueue(db, "record_title", recordId, 0, force);
}

export function enqueueDaySummary(
  db: Db,
  date: string,
  delayMs = DAY_SUMMARY_DEBOUNCE_MS,
  force = false,
): void {
  // Either day-side feature being on leaves the job something to do.
  const prefs = getPreferences(db);
  if (!force && !prefs.aiDaySummaries && !prefs.aiAutoMetrics) return;
  enqueue(db, "day_summary", date, delayMs, force);
}

export function claimNextJob(db: Db, now = Date.now()): JobRow | null {
  const row = db
    .prepare(
      `UPDATE ai_jobs
          SET status = 'running', attempts = attempts + 1, updated_at = ?
        WHERE id = (
          SELECT id FROM ai_jobs
           WHERE status = 'pending' AND run_after <= ?
           ORDER BY run_after ASC, created_at ASC
           LIMIT 1)
        RETURNING *`,
    )
    .get(now, now) as unknown as JobRow | undefined;
  return row ?? null;
}

/**
 * Marks a claimed job finished. Guarded on `status = 'running'` so a re-queue
 * that landed while the job was in flight is not overwritten.
 */
export function completeJob(db: Db, id: string): void {
  db.prepare(`UPDATE ai_jobs SET status = 'done', updated_at = ? WHERE id = ? AND status = 'running'`)
    .run(Date.now(), id);
}

export function failJob(db: Db, job: JobRow, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const now = Date.now();
  if (job.attempts >= MAX_ATTEMPTS) {
    db.prepare(
      `UPDATE ai_jobs SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ? AND status = 'running'`,
    ).run(message.slice(0, 2000), now, job.id);
    return;
  }
  const backoff = Math.min(2 ** job.attempts * 5_000, 10 * 60_000);
  db.prepare(
    `UPDATE ai_jobs SET status = 'pending', run_after = ?, last_error = ?, updated_at = ?
      WHERE id = ? AND status = 'running'`,
  ).run(now + backoff, message.slice(0, 2000), now, job.id);
}

/** Jobs left `running` by a crash are reclaimed on the next boot. */
export function requeueStaleJobs(db: Db): void {
  db.prepare(`UPDATE ai_jobs SET status = 'pending', updated_at = ? WHERE status = 'running'`).run(
    Date.now(),
  );
}

export function jobStats(db: Db): Record<string, number> {
  const rows = db
    .prepare(`SELECT status, COUNT(*) AS n FROM ai_jobs GROUP BY status`)
    .all() as unknown as { status: string; n: number }[];
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}
