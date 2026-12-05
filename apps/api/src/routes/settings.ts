import type { FastifyInstance } from "fastify";
import { z } from "zod";
import * as repo from "../db/repo.js";
import { jobStats } from "../ai/jobs.js";
import { listConnectedClients } from "../oauth.js";

export async function registerSettingsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/settings", async () => {
    const { config, db } = app;
    return {
      timeZone: config.JOURNAL_TZ,
      dayStartHour: config.JOURNAL_DAY_START_HOUR,
      aiEnabled: Boolean(app.worker),
      aiModels: { title: config.AI_TITLE_MODEL, day: config.AI_DAY_MODEL },
      maxUploadBytes: config.MAX_UPLOAD_BYTES,
      webhookPath: "/api/webhooks/ring",
      // The token is a secret the user already holds; showing it here saves a
      // trip to the server's .env when configuring the ring.
      webhookTokenSet: Boolean(config.WEBHOOK_TOKEN),
      storage: repo.storageUsage(db),
      jobs: jobStats(db),
      connectedApps: listConnectedClients(db).map((c) => ({ id: c.id, name: c.name })),
      ...repo.getPreferences(db),
    };
  });

  app.patch("/api/settings", async (request) => {
    const patch = z
      .object({
        trackCycle: z.boolean().optional(),
        aiEntryTitles: z.boolean().optional(),
        aiDaySummaries: z.boolean().optional(),
        aiAutoMetrics: z.boolean().optional(),
      })
      .strict()
      .parse(request.body);
    return repo.updatePreferences(app.db, patch);
  });
}
