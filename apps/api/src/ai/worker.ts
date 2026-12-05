import type { Db } from "../db/index.js";
import type { Config } from "../config.js";
import type { Summarizer } from "./client.js";
import { claimNextJob, completeJob, failJob, requeueStaleJobs, type JobRow } from "./jobs.js";
import * as repo from "../db/repo.js";
import { transaction } from "../db/index.js";
import { formatDayStart, isAfterMidnight, timeOfDay } from "@journal/shared";

const POLL_INTERVAL_MS = 2_000;

export interface WorkerLogger {
  info(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

export class AiWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly summarizer: Summarizer,
    private readonly log: WorkerLogger,
  ) {}

  start(): void {
    if (this.timer) return;
    requeueStaleJobs(this.db);
    this.timer = setInterval(() => void this.tick(), POLL_INTERVAL_MS);
    // Never hold the process open just to poll an empty queue.
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Drains the queue. Exposed so tests and `/regenerate` can run it directly. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let handled = 0;
    try {
      for (;;) {
        const job = claimNextJob(this.db);
        if (!job) break;
        await this.run(job);
        handled++;
      }
    } finally {
      this.running = false;
    }
    return handled;
  }

  private async run(job: JobRow): Promise<void> {
    try {
      if (job.kind === "record_title") await this.runRecordTitle(job);
      else await this.runDaySummary(job);
      completeJob(this.db, job.id);
    } catch (err) {
      this.log.error({ err, job: job.id, kind: job.kind }, "ai job failed");
      failJob(this.db, job, err);
    }
  }

  private async runRecordTitle(job: JobRow): Promise<void> {
    const record = repo.getRecord(this.db, job.target_id);
    // A record deleted before its title was written is not an error.
    if (!record || !record.text.trim()) return;
    // The switch may have been thrown while this sat in the queue.
    if (job.force !== 1 && !repo.getPreferences(this.db).aiEntryTitles) return;
    const { title } = await this.summarizer.recordTitle(record.text);
    repo.setRecordTitle(this.db, record.id, title.trim());
  }

  private async runDaySummary(job: JobRow): Promise<void> {
    const day = repo.getDay(this.db, job.target_id);
    if (!day) return;
    const records = repo.listRecordsForDay(this.db, job.target_id);
    if (records.length === 0) return;

    // A regenerate tap runs both halves whatever the switches say; otherwise a
    // job queued before they were thrown stops here, before the day's entries
    // are ever sent anywhere. With both off there is nothing left to ask for.
    const prefs = repo.getPreferences(this.db);
    const force = job.force === 1;
    const wantSummary = force || prefs.aiDaySummaries;
    const wantMetrics = force || prefs.aiAutoMetrics;
    if (!wantSummary && !wantMetrics) return;

    const boundary = this.config.dayBoundary;
    const lines = records.map((r, i) => {
      const time = timeOfDay(r.timestamp, boundary.timeZone);
      // The day runs past midnight, so say which times are on the far side of it.
      const night = isAfterMidnight(r.timestamp, boundary) ? " (after midnight)" : "";
      const tags = r.tags.length ? ` [${r.tags.join(", ")}]` : "";
      const body = r.text.trim() || `(${r.media.map((m) => m.kind).join(", ") || "empty entry"})`;
      return `#${i + 1} ${time}${night} — ${body}${tags}`;
    });

    // Only the user's own values are context; anything the job wrote last
    // time is re-extracted from scratch.
    const owned = repo.userOwnedFields(this.db, day.date);
    const userMetrics = repo.userMetrics(this.db, day.date);
    const extract = wantMetrics
      ? repo.extractableFields(prefs).filter((f) => !owned.includes(f))
      : [];
    const result = await this.summarizer.daySummary({
      date: day.date,
      wantSummary,
      dayStartsAt: boundary.startHour > 0 ? formatDayStart(boundary.startHour) : null,
      mood: typeof userMetrics.mood === "number" ? userMetrics.mood : null,
      lines,
      existingTags: day.tags,
      extract,
      userMetrics,
    });
    transaction(this.db, () => {
      if (result.title !== undefined && result.summary !== undefined) {
        repo.setDaySummary(this.db, day.date, {
          title: result.title.trim(),
          summary: result.summary.trim(),
          tags: result.tags ?? [],
        });
      }
      // Skipped rather than called with an empty ask: `applyAiMetrics` rewrites
      // the provenance and the extraction stamp, so an empty run would erase
      // what an earlier one found.
      if (extract.length > 0) {
        const sources = Object.fromEntries(
          Object.entries(result.sources).map(([field, entries]) => [
            field,
            [...new Set(entries)].flatMap((n) => records[n - 1]?.id ?? []),
          ]),
        );
        repo.applyAiMetrics(this.db, day.date, result.metrics, extract, sources);
      }
    });
  }
}
