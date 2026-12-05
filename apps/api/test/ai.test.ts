import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeContext, type TestContext } from "./helpers.js";
import { AiWorker } from "../src/ai/worker.js";
import {
  DAY_SUMMARY_DEBOUNCE_MS,
  claimNextJob,
  enqueueDaySummary,
  enqueueRecordTitle,
} from "../src/ai/jobs.js";

const silent = { info() {}, error() {} };

describe("ai worker", () => {
  let ctx: TestContext;
  let worker: AiWorker;
  const auth = () => ({ cookie: ctx.cookie });

  beforeEach(async () => {
    ctx = await makeContext();
    worker = new AiWorker(ctx.app.db, ctx.app.config, ctx.summarizer, silent);
  });
  afterEach(async () => {
    await ctx.close();
  });

  const addRecord = (text: string, timestamp: number) =>
    ctx.app
      .inject({ method: "POST", url: "/api/records", headers: auth(), payload: { text, timestamp } })
      .then((r) => r.json());
  const getDay = (date: string) =>
    ctx.app
      .inject({ method: "GET", url: `/api/days/${date}`, headers: auth() })
      .then((r) => r.json());

  it("titles a record and summarizes its day", async () => {
    const record = await addRecord("cycled to the lake", Date.parse("2026-09-08T10:00:00Z"));
    // The day job is debounced into the future; run it now.
    enqueueDaySummary(ctx.app.db, record.dayDate, 0);

    const handled = await worker.tick();
    expect(handled).toBe(2);

    const day = await ctx.app
      .inject({ method: "GET", url: `/api/days/${record.dayDate}`, headers: auth() })
      .then((r) => r.json());
    expect(day.title).toBe("a day");
    expect(day.summary).toBe("things happened");
    expect(day.tags).toContain("generated");
    expect(day.records[0].title).toBe("title for cycled to the lake");
  });

  it("tells the summarizer which entries are on the far side of midnight", async () => {
    // 23:00 and 01:30 Berlin, both on the journal day 2026-09-08.
    const evening = await addRecord("wound down", Date.parse("2026-09-08T21:00:00Z"));
    const night = await addRecord("still awake, mood 2", Date.parse("2026-09-08T23:30:00Z"));
    expect(night.dayDate).toBe(evening.dayDate);

    enqueueDaySummary(ctx.app.db, evening.dayDate, 0);
    await worker.tick();

    const call = ctx.summarizer.dayCalls.at(-1)!;
    expect(call.dayStartsAt).toBe("04:00");
    expect(call.lines).toEqual([
      "#1 23:00 — wound down",
      "#2 01:30 (after midnight) — still awake, mood 2",
    ]);
  });

  it("keeps tags the user added when the summary suggests its own", async () => {
    const record = await addRecord("gardening", Date.parse("2026-09-08T10:00:00Z"));
    await ctx.app.inject({
      method: "PATCH",
      url: `/api/days/${record.dayDate}`,
      headers: auth(),
      payload: { tags: ["mine"] },
    });
    enqueueDaySummary(ctx.app.db, record.dayDate, 0);
    await worker.tick();

    const day = await ctx.app
      .inject({ method: "GET", url: `/api/days/${record.dayDate}`, headers: auth() })
      .then((r) => r.json());
    expect(day.tags).toEqual(["generated", "mine"]);
  });

  it("debounces a burst of records into one day job", async () => {
    for (let i = 0; i < 4; i++) {
      await addRecord(`burst ${i}`, Date.parse("2026-09-08T10:00:00Z") + i * 1000);
    }
    const dayJobs = ctx.app.db
      .prepare("SELECT run_after FROM ai_jobs WHERE kind = 'day_summary'")
      .all() as unknown as { run_after: number }[];
    expect(dayJobs).toHaveLength(1);
    // The single job sits at the end of the debounce window, not the start.
    expect(dayJobs[0]!.run_after).toBeGreaterThan(Date.now() + DAY_SUMMARY_DEBOUNCE_MS - 5_000);
  });

  it("does not claim a job before its run_after", async () => {
    const record = await addRecord("later", Date.parse("2026-09-08T10:00:00Z"));
    ctx.app.db.prepare("DELETE FROM ai_jobs WHERE kind = 'record_title'").run();
    enqueueDaySummary(ctx.app.db, record.dayDate);
    expect(claimNextJob(ctx.app.db)).toBeNull();
    expect(claimNextJob(ctx.app.db, Date.now() + DAY_SUMMARY_DEBOUNCE_MS + 1)).not.toBeNull();
  });

  it("retries a failing job with backoff, then gives up", async () => {
    const record = await addRecord("boom", Date.parse("2026-09-08T10:00:00Z"));
    ctx.app.db.prepare("DELETE FROM ai_jobs").run();
    const failing = {
      async recordTitle(): Promise<{ title: string }> {
        throw new Error("model unavailable");
      },
      async daySummary(): Promise<never> {
        throw new Error("unused");
      },
    };
    const failingWorker = new AiWorker(ctx.app.db, ctx.app.config, failing, silent);

    enqueueRecordTitle(ctx.app.db, record.id);
    for (let attempt = 1; attempt <= 5; attempt++) {
      await failingWorker.tick();
      const job = ctx.app.db.prepare("SELECT * FROM ai_jobs").get() as unknown as {
        status: string;
        attempts: number;
        last_error: string;
      };
      expect(job.attempts).toBe(attempt);
      expect(job.last_error).toBe("model unavailable");
      expect(job.status).toBe(attempt === 5 ? "failed" : "pending");
      // Let the next tick see the job despite its backoff.
      ctx.app.db.prepare("UPDATE ai_jobs SET run_after = 0 WHERE status = 'pending'").run();
    }
  });

  it("skips a record deleted before its title was written", async () => {
    const record = await addRecord("fleeting", Date.parse("2026-09-08T10:00:00Z"));
    await ctx.app.inject({
      method: "DELETE",
      url: `/api/records/${record.id}`,
      headers: auth(),
    });
    ctx.app.db.prepare("UPDATE ai_jobs SET run_after = 0").run();
    await expect(worker.tick()).resolves.toBeGreaterThan(0);
    const failed = ctx.app.db
      .prepare("SELECT COUNT(*) AS n FROM ai_jobs WHERE status = 'failed'")
      .get() as unknown as { n: number };
    expect(failed.n).toBe(0);
  });

  describe("feature switches", () => {
    const NOON = Date.parse("2026-09-08T10:00:00Z");
    const setPrefs = (payload: Record<string, boolean>) =>
      ctx.app.inject({ method: "PATCH", url: "/api/settings", headers: auth(), payload });
    const jobs = (kind: string) =>
      (
        ctx.app.db
          .prepare("SELECT COUNT(*) AS n FROM ai_jobs WHERE kind = ?")
          .get(kind) as unknown as { n: number }
      ).n;
    const dayJob = () =>
      ctx.app.db.prepare("SELECT * FROM ai_jobs WHERE kind = 'day_summary'").get() as unknown as
        | { status: string; force: number }
        | undefined;

    it("does not queue a title when entry titles are off", async () => {
      await setPrefs({ aiEntryTitles: false });
      const record = await addRecord("cycled to the lake", NOON);
      expect(jobs("record_title")).toBe(0);

      enqueueDaySummary(ctx.app.db, record.dayDate, 0);
      expect(await worker.tick()).toBe(1);
      expect(ctx.summarizer.recordCalls).toEqual([]);
      const day = await getDay(record.dayDate);
      expect(day.records[0].title).toBeNull();
    });

    it("makes no day call at all when both day switches are off", async () => {
      await setPrefs({ aiDaySummaries: false, aiAutoMetrics: false });
      const record = await addRecord("cycled to the lake", NOON);

      // Not even a row: the automatic triggers go through the same helper.
      expect(jobs("day_summary")).toBe(0);
      await worker.tick();
      expect(ctx.summarizer.dayCalls).toEqual([]);
      expect(jobs("record_title")).toBe(1);
      const day = await getDay(record.dayDate);
      expect(day.title).toBeNull();
      expect(day.metricsMissing).toEqual([]);
    });

    it("asks for the metrics alone when day summaries are off", async () => {
      await setPrefs({ aiDaySummaries: false });
      const record = await addRecord("mood 4", NOON);
      ctx.summarizer.metrics = { mood: 4 };
      enqueueDaySummary(ctx.app.db, record.dayDate, 0);
      await worker.tick();

      const call = ctx.summarizer.dayCalls.at(-1)!;
      expect(call.wantSummary).toBe(false);
      expect(call.extract).toContain("mood");
      const day = await getDay(record.dayDate);
      expect(day.title).toBeNull();
      expect(day.summary).toBeNull();
      expect(day.metrics.mood ?? day.mood).toBe(4);
    });

    it("asks for the summary alone when auto metrics are off, keeping what was found before", async () => {
      const record = await addRecord("mood 4", NOON);
      ctx.summarizer.metrics = { mood: 4 };
      ctx.summarizer.sources = { mood: [1] };
      enqueueDaySummary(ctx.app.db, record.dayDate, 0);
      await worker.tick();
      const before = await getDay(record.dayDate);
      expect(before.aiFields).toContain("mood");
      expect(before.metricSources.mood).toEqual([record.id]);

      await setPrefs({ aiAutoMetrics: false });
      enqueueDaySummary(ctx.app.db, record.dayDate, 0);
      await worker.tick();

      expect(ctx.summarizer.dayCalls.at(-1)!.extract).toEqual([]);
      const day = await getDay(record.dayDate);
      expect(day.title).toBe("a day");
      // The earlier extraction is not erased by a run that did not ask for it.
      expect(day.aiFields).toContain("mood");
      expect(day.metricSources.mood).toEqual([record.id]);
      expect(day.metricsMissing).toEqual([]);
    });

    it("drops a day job queued before the switches were thrown", async () => {
      const record = await addRecord("cycled to the lake", NOON);
      enqueueDaySummary(ctx.app.db, record.dayDate, 0);
      expect(jobs("day_summary")).toBe(1);

      await setPrefs({ aiDaySummaries: false, aiAutoMetrics: false });
      await worker.tick();

      expect(ctx.summarizer.dayCalls).toEqual([]);
      // Nothing went wrong, so it is done rather than retried into `failed`.
      expect(dayJob()!.status).toBe("done");
    });

    it("runs both halves on demand with every switch off", async () => {
      await setPrefs({ aiEntryTitles: false, aiDaySummaries: false, aiAutoMetrics: false });
      const record = await addRecord("mood 4", NOON);
      ctx.summarizer.metrics = { mood: 4 };

      await ctx.app.inject({
        method: "POST",
        url: `/api/days/${record.dayDate}/regenerate`,
        headers: auth(),
      });
      await ctx.app.inject({
        method: "POST",
        url: `/api/records/${record.id}/regenerate`,
        headers: auth(),
      });
      expect(dayJob()!.force).toBe(1);
      await worker.tick();

      const call = ctx.summarizer.dayCalls.at(-1)!;
      expect(call.wantSummary).toBe(true);
      expect(call.extract).toContain("mood");
      const day = await getDay(record.dayDate);
      expect(day.title).toBe("a day");
      expect(day.records[0].title).toBe("title for mood 4");
    });

    it("keeps a forced job forced when an automatic enqueue coalesces onto it", async () => {
      await setPrefs({ aiDaySummaries: false, aiAutoMetrics: false });
      const record = await addRecord("mood 4", NOON);
      await ctx.app.inject({
        method: "POST",
        url: `/api/days/${record.dayDate}/regenerate`,
        headers: auth(),
      });
      // A second entry on the same day merges into the live row.
      await addRecord("and a nap", NOON + 60_000);

      expect(jobs("day_summary")).toBe(1);
      expect(dayJob()!.force).toBe(1);
    });
  });
});
