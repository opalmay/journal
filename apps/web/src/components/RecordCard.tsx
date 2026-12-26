import { useState } from "react";
import { Link } from "react-router";
import type { DayBoundary, RecordDTO } from "@journal/shared";
import { isAfterMidnight, timeOfDay } from "@journal/shared";
import { Button, Chip, ErrorNote } from "./ui.js";
import { TagInput } from "./TagInput.js";
import { useDeleteRecord, useRegenerate, useUpdateRecord } from "../lib/queries.js";

/** Short journal-day label, e.g. "Mon 14 Dec", with the year when it isn't this one. */
function formatShortDay(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  return d.toLocaleDateString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: d.getUTCFullYear() === new Date().getFullYear() ? undefined : "numeric",
    timeZone: "UTC",
  });
}

/** Where an entry came from, when it was not typed in here. */
const SOURCE_BADGES: Partial<Record<RecordDTO["source"], { label: string; title: string; color: string }>> = {
  ring: { label: "ring", title: "Captured by the ring", color: "bg-sapphire/15 text-sapphire" },
  mcp: { label: "mcp", title: "Added by an MCP client", color: "bg-peach/15 text-peach" },
};

function SourceBadge({ source }: { source: RecordDTO["source"] }) {
  const badge = SOURCE_BADGES[source];
  if (!badge) return null;
  return (
    <span
      title={badge.title}
      className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold tracking-wide uppercase ${badge.color}`}
    >
      <span className="inline-block size-2 rounded-full border-[1.5px] border-current" />
      {badge.label}
    </span>
  );
}

function MediaBlock({ media }: { media: RecordDTO["media"] }) {
  if (media.length === 0) return null;
  return (
    <div className="mt-3 flex flex-col gap-2">
      {media.map((item) => {
        if (item.kind === "audio") {
          return <audio key={item.id} controls preload="none" src={item.url} className="w-full max-w-md" />;
        }
        if (item.kind === "image") {
          return (
            <a key={item.id} href={item.url} target="_blank" rel="noreferrer">
              <img
                src={item.url}
                alt={item.originalName ?? "attachment"}
                loading="lazy"
                className="max-h-96 rounded-lg border border-surface1 object-contain"
              />
            </a>
          );
        }
        if (item.kind === "video") {
          return <video key={item.id} controls preload="none" src={item.url} className="max-h-96 rounded-lg" />;
        }
        return (
          <a
            key={item.id}
            href={item.url}
            target="_blank"
            rel="noreferrer"
            className="text-sm text-blue hover:underline"
          >
            {item.originalName ?? "attachment"}
          </a>
        );
      })}
    </div>
  );
}

export function RecordCard({
  record,
  day,
  onTagClick,
  aiEnabled,
  pickedUp = [],
  showDate = false,
}: {
  record: RecordDTO;
  day: DayBoundary;
  onTagClick?: (tag: string) => void;
  aiEnabled?: boolean;
  /** What the day summary took from this entry, e.g. "slept 7h". */
  pickedUp?: string[];
  /** Show the entry's journal day, for lists not grouped by day. */
  showDate?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(record.text);
  const [tags, setTags] = useState(record.tags);
  const update = useUpdateRecord();
  const remove = useDeleteRecord();
  const regenerate = useRegenerate();

  const save = () => {
    update.mutate(
      { id: record.id, text, tags },
      { onSuccess: () => setEditing(false) },
    );
  };

  return (
    <article className="group relative rounded-xl border border-surface1 bg-surface0/50 p-4 transition-colors hover:border-surface2">
      <header className="flex flex-wrap items-center gap-2">
        {showDate && (
          <Link
            to={`/day/${record.dayDate}`}
            className="text-xs font-semibold text-subtext1 hover:text-mauve"
          >
            {formatShortDay(record.dayDate)}
          </Link>
        )}
        <time
          dateTime={new Date(record.timestamp).toISOString()}
          // Written past midnight, so the clock reads earlier than the entries above it.
          title={isAfterMidnight(record.timestamp, day) ? `After midnight, on ${record.dayDate}` : undefined}
          className="font-mono text-xs text-overlay1 tabular-nums"
        >
          {timeOfDay(record.timestamp, day.timeZone)}
        </time>
        <SourceBadge source={record.source} />
        {record.title && <h3 className="text-sm font-semibold text-text">{record.title}</h3>}
        <div className="ml-auto flex gap-1 transition-opacity [@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-within:opacity-100">
          {aiEnabled && (
            <Button
              variant="danger"
              onClick={() => regenerate.mutate({ kind: "record", id: record.id })}
              title="Regenerate the title"
            >
              ↻
            </Button>
          )}
          <Button variant="danger" onClick={() => setEditing((v) => !v)}>
            {editing ? "Cancel" : "Edit"}
          </Button>
          <Button
            variant="danger"
            onClick={() => {
              if (confirm("Delete this entry? Its media is deleted too.")) remove.mutate(record.id);
            }}
          >
            Delete
          </Button>
        </div>
      </header>

      {editing ? (
        <div className="mt-3 flex flex-col gap-2">
          <textarea
            value={text}
            onChange={(event) => setText(event.target.value)}
            rows={Math.min(12, Math.max(3, text.split("\n").length + 1))}
            className="w-full resize-y rounded-lg border border-surface1 bg-mantle p-3 text-sm text-text outline-none focus:border-mauve"
          />
          <TagInput value={tags} onChange={setTags} />
          <ErrorNote error={update.error} />
          <div className="flex gap-2">
            <Button variant="primary" onClick={save} disabled={update.isPending}>
              {update.isPending ? "Saving…" : "Save"}
            </Button>
          </div>
        </div>
      ) : (
        record.text.trim() && (
          <p className="mt-2 text-sm leading-relaxed whitespace-pre-wrap text-subtext1">
            {record.text}
          </p>
        )
      )}

      <MediaBlock media={record.media} />

      {pickedUp.length > 0 && !editing && (
        <p
          className="mt-2 text-xs text-overlay1"
          title="What the day summary took from this entry"
        >
          <span className="text-mauve">picked up</span> {pickedUp.join(" · ")}
        </p>
      )}

      {record.tags.length > 0 && !editing && (
        <div className="mt-3 flex flex-wrap gap-1">
          {record.tags.map((tag) => (
            <Chip key={tag} onClick={onTagClick ? () => onTagClick(tag) : undefined}>
              #{tag}
            </Chip>
          ))}
        </div>
      )}
      <ErrorNote error={remove.error} />
    </article>
  );
}
