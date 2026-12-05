import { useState } from "react";
import { formatDayStart } from "@journal/shared";
import { Button, Card, Chip, ErrorNote, Spinner } from "../components/ui.js";
import { useRevokeApp, useSettings, useUpdateSettings } from "../lib/queries.js";
import { RemindersCard } from "../components/RemindersCard.js";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/**
 * One switch per AI feature. Entry titles are a cheap model once per entry;
 * the day summary and the metrics it reads out of the entries share a single
 * expensive call, so turning both off is what stops that call happening.
 */
const AI_TOGGLES = [
  { key: "aiEntryTitles", label: "entry titles", hint: "A title for each entry. Cheap." },
  {
    key: "aiDaySummaries",
    label: "day summaries",
    hint: "The day's title, summary and tags.",
  },
  {
    key: "aiAutoMetrics",
    label: "auto metrics",
    hint: "Mood, sleep and the rest, read out of the day's entries.",
  },
] as const;

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-surface1/60 py-2 last:border-0">
      <span className="text-sm text-subtext0">{label}</span>
      <span className="text-right text-sm text-text">{children}</span>
    </div>
  );
}

export function SettingsPage() {
  const { data, isPending, error } = useSettings();
  const updateSettings = useUpdateSettings();
  const revokeApp = useRevokeApp();
  const [copied, setCopied] = useState(false);

  if (isPending) return <Spinner />;
  if (error) return <ErrorNote error={error} />;
  const settings = data!;

  const webhookUrl = `${window.location.origin}${settings.webhookPath}`;
  const curl = [
    `curl -X POST ${webhookUrl} \\`,
    `  -H "X-Webhook-Token: $WEBHOOK_TOKEN" \\`,
    `  -F "audio=@recording.m4a;type=audio/mp4" \\`,
    `  -F "transcription=what you said" \\`,
    `  -F "recordedAt=$(date +%s000)" \\`,
    `  -F "client=ring"`,
  ].join("\n");

  const copy = async () => {
    await navigator.clipboard.writeText(webhookUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="flex flex-col gap-5">
      <h1 className="text-lg font-semibold text-text">Settings</h1>

      <Card className="p-4">
        <h2 className="mb-2 text-sm font-semibold text-mauve">Journal</h2>
        <Row label="Timezone">{settings.timeZone}</Row>
        <Row label="Day starts at">
          {settings.dayStartHour === 0 ? (
            "midnight"
          ) : (
            <>
              {formatDayStart(settings.dayStartHour)}{" "}
              <span className="text-xs text-overlay1">— a late entry counts as the day before</span>
            </>
          )}
        </Row>
        <Row label="AI">
          {settings.aiEnabled ? (
            <span className="inline-flex flex-wrap justify-end gap-1">
              {AI_TOGGLES.map(({ key, label, hint }) => (
                <Chip
                  key={key}
                  active={settings[key]}
                  title={hint}
                  onClick={() => updateSettings.mutate({ [key]: !settings[key] })}
                >
                  {label}
                </Chip>
              ))}
            </span>
          ) : (
            <span className="text-overlay1">off — set ANTHROPIC_API_KEY</span>
          )}
        </Row>
        {settings.aiEnabled && (
          <Row label="Models">
            <span className="font-mono text-xs">
              {settings.aiModels.title} · {settings.aiModels.day}
            </span>
          </Row>
        )}
        <Row label="Track menstrual cycle">
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={settings.trackCycle}
              disabled={updateSettings.isPending}
              onChange={(e) => updateSettings.mutate({ trackCycle: e.target.checked })}
              className="accent-mauve"
            />
            <span className="text-xs text-overlay1">{settings.trackCycle ? "on" : "off"}</span>
          </label>
        </Row>
        <Row label="Max upload">{formatBytes(settings.maxUploadBytes)}</Row>
        <Row label="Stored media">
          {settings.storage.files} files · {formatBytes(settings.storage.bytes)}
        </Row>
        <Row label="AI jobs">
          {Object.entries(settings.jobs).length === 0
            ? "none"
            : Object.entries(settings.jobs)
                .map(([status, count]) => `${count} ${status}`)
                .join(", ")}
        </Row>
        {settings.connectedApps.length > 0 && (
          <Row label="Connected apps">
            {settings.connectedApps.map((app, i) => (
              <span key={app.id}>
                {i > 0 && " · "}
                {app.name}{" "}
                <button
                  type="button"
                  disabled={revokeApp.isPending}
                  onClick={() => revokeApp.mutate(app.id)}
                  className="text-xs text-overlay1 hover:text-red"
                >
                  revoke
                </button>
              </span>
            ))}
          </Row>
        )}
      </Card>

      <RemindersCard />

      <Card className="p-4">
        <h2 className="mb-2 text-sm font-semibold text-mauve">Ring webhook</h2>
        <p className="text-sm text-subtext0">
          Point the device at this URL. It must be reachable over HTTPS and carry the shared token
          in an <code className="font-mono text-xs">X-Webhook-Token</code> header, or as a{" "}
          <code className="font-mono text-xs">?token=</code> query parameter if the device only
          lets you set a URL.
        </p>
        <div className="mt-3 flex items-center gap-2">
          <code className="flex-1 truncate rounded-lg bg-mantle px-3 py-2 font-mono text-xs text-sky">
            {webhookUrl}
          </code>
          <Button onClick={() => void copy()}>{copied ? "Copied" : "Copy"}</Button>
        </div>
        {!settings.webhookTokenSet && (
          <p className="mt-2 text-xs text-yellow">
            WEBHOOK_TOKEN is not set — the webhook returns 503 until it is.
          </p>
        )}
        <pre className="mt-3 overflow-x-auto rounded-lg bg-crust p-3 font-mono text-[11px] leading-relaxed text-subtext0">
          {curl}
        </pre>
      </Card>
    </div>
  );
}
