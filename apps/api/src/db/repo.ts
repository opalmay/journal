import type { Db } from "./index.js";
import { transaction } from "./index.js";
import { uuidv7, randomUUID } from "../ids.js";
import { METRIC_FIELDS, dateKeyFromTimestamp, hoursBetween, normalizeTag } from "@journal/shared";
import type { DayBoundary } from "@journal/shared";
import type {
  AiField,
  DayDTO,
  DayMetrics,
  DayDetailDTO,
  MediaDTO,
  MediaKind,
  RecordDTO,
  RecordSource,
  TagDTO,
} from "@journal/shared";

// --- row shapes ----------------------------------------------------------

interface DayRow {
  date: string;
  title: string | null;
  summary: string | null;
  note: string | null;
  mood: number | null;
  energy: number | null;
  sleep_start: string | null;
  sleep_end: string | null;
  sleep_hours: number | null;
  sleep_quality: string | null;
  sleep_wakings: number | null;
  nap_start: string | null;
  nap_end: string | null;
  nap_hours: number | null;
  appetite: string | null;
  social: string | null;
  cycle_day: number | null;
  caffeine: number | null;
  alcohol: number | null;
  exercise: string | null;
  intake: string | null;
  user_fields: string;
  metric_sources: string;
  metrics_extracted_at: number | null;
  ai_generated_at: number | null;
  created_at: number;
  updated_at: number;
}

interface RecordRow {
  id: string;
  day_date: string;
  timestamp: number;
  text: string;
  title: string | null;
  source: string;
  client_name: string | null;
  dedupe_key: string | null;
  ai_generated_at: number | null;
  created_at: number;
  updated_at: number;
}

interface MediaRow {
  id: string;
  record_id: string;
  kind: string;
  rel_path: string;
  mime_type: string;
  original_name: string | null;
  size_bytes: number;
  duration_ms: number | null;
  created_at: number;
}

// --- days ----------------------------------------------------------------

/** Creates the day row if it does not exist yet. Days are never pre-seeded. */
export function ensureDay(db: Db, date: string, now = Date.now()): void {
  db.prepare(
    `INSERT INTO days (date, created_at, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (date) DO NOTHING`,
  ).run(date, now, now);
}

/** The `days` column behind each metric. */
const METRIC_COLUMNS: Record<keyof DayMetrics, keyof DayRow & string> = {
  energy: "energy",
  sleepStart: "sleep_start",
  sleepEnd: "sleep_end",
  sleepHours: "sleep_hours",
  sleepQuality: "sleep_quality",
  sleepWakings: "sleep_wakings",
  napStart: "nap_start",
  napEnd: "nap_end",
  napHours: "nap_hours",
  appetite: "appetite",
  social: "social",
  cycleDay: "cycle_day",
  caffeine: "caffeine",
  alcohol: "alcohol",
  exercise: "exercise",
  intake: "intake",
};

const AI_COLUMNS: Record<AiField, keyof DayRow & string> = { mood: "mood", ...METRIC_COLUMNS };
export const AI_FIELDS = Object.keys(AI_COLUMNS) as AiField[];

/** A derived cycle day only counts on this long from the last known one. */
const CYCLE_DERIVE_MAX_DAYS = 45;

function userFields(row: DayRow): Set<AiField> {
  return new Set(JSON.parse(row.user_fields) as AiField[]);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Fields the day summary job is asked to look for, given the preferences. */
export function extractableFields(prefs: Preferences): AiField[] {
  return AI_FIELDS.filter((f) => f !== "cycleDay" || prefs.trackCycle);
}

function toDayDTO(
  row: DayRow,
  tags: string[],
  recordCount: number,
  prefs: Preferences,
  derivedCycleDay: number | null = null,
): DayDTO {
  const metrics = Object.fromEntries(
    METRIC_FIELDS.map((f) => [f, row[METRIC_COLUMNS[f]]]),
  ) as DayMetrics;
  if (!prefs.trackCycle) metrics.cycleDay = null;
  const cycleDayDerived = metrics.cycleDay === null && derivedCycleDay !== null;
  if (cycleDayDerived) metrics.cycleDay = derivedCycleDay;

  // Sleep given as the two times it ran between carries its own length; the
  // stored figure is what a night or nap described only as hours leaves.
  const night = hoursBetween(metrics.sleepStart, metrics.sleepEnd);
  const nap = hoursBetween(metrics.napStart, metrics.napEnd);
  if (night !== null) metrics.sleepHours = night;
  if (nap !== null) metrics.napHours = nap;
  // Hours that follow from a pair of times belong to the times, so they are
  // flagged neither as the summary's own nor as something it failed to find.
  const derivedHours = (f: AiField) =>
    (f === "sleepHours" && night !== null) || (f === "napHours" && nap !== null);

  const owned = userFields(row);
  const extracted = row.metrics_extracted_at !== null;
  const asked = extractableFields(prefs);
  const aiFields = extracted
    ? asked.filter((f) => !owned.has(f) && !derivedHours(f) && row[AI_COLUMNS[f]] !== null)
    : [];
  const sources = JSON.parse(row.metric_sources) as Partial<Record<AiField, string[]>>;
  return {
    date: row.date,
    title: row.title,
    summary: row.summary,
    note: row.note,
    mood: row.mood as DayDTO["mood"],
    metrics,
    aiFields,
    metricSources: Object.fromEntries(
      aiFields.filter((f) => sources[f]?.length).map((f) => [f, sources[f]!]),
    ),
    // What the next run will look for, so the list goes quiet when nothing will
    // look again — without disturbing what an earlier run already found.
    metricsMissing: extracted && prefs.aiAutoMetrics
      ? asked.filter(
          (f) =>
            !owned.has(f) &&
            row[AI_COLUMNS[f]] === null &&
            !derivedHours(f) &&
            !(f === "cycleDay" && cycleDayDerived),
        )
      : [],
    cycleDayDerived,
    tags,
    recordCount,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Counts the cycle on from the latest earlier day with a known cycle day, for
 * days that have none of their own.
 */
function derivedCycleDays(db: Db, rows: DayRow[], prefs: Preferences): Map<string, number> {
  const out = new Map<string, number>();
  const pending = rows.filter((r) => r.cycle_day === null);
  if (!prefs.trackCycle || pending.length === 0) return out;
  const dates = pending.map((r) => r.date).sort();
  const anchors = db
    .prepare(
      `SELECT date, cycle_day FROM days
        WHERE cycle_day IS NOT NULL AND date < ? AND date >= date(?, ?)
        ORDER BY date`,
    )
    .all(dates[dates.length - 1]!, dates[0]!, `-${CYCLE_DERIVE_MAX_DAYS} days`) as unknown as {
    date: string;
    cycle_day: number;
  }[];
  for (const date of dates) {
    let anchor: (typeof anchors)[number] | undefined;
    for (const a of anchors) if (a.date < date) anchor = a;
    if (!anchor) continue;
    const gap = daysBetween(anchor.date, date);
    const day = anchor.cycle_day + gap;
    if (gap < CYCLE_DERIVE_MAX_DAYS && day <= 60) out.set(date, day);
  }
  return out;
}

export function listDays(db: Db, from: string, to: string): DayDTO[] {
  const rows = db
    .prepare(`SELECT * FROM days WHERE date BETWEEN ? AND ? ORDER BY date DESC`)
    .all(from, to) as unknown as DayRow[];
  if (rows.length === 0) return [];
  const dates = rows.map((r) => r.date);
  const tags = tagsByDay(db, dates);
  const counts = recordCountsByDay(db, dates);
  const prefs = getPreferences(db);
  const cycle = derivedCycleDays(db, rows, prefs);
  return rows.map((r) =>
    toDayDTO(r, tags.get(r.date) ?? [], counts.get(r.date) ?? 0, prefs, cycle.get(r.date)),
  );
}

export function getDay(db: Db, date: string): DayDTO | null {
  const row = getDayRow(db, date);
  if (!row) return null;
  const prefs = getPreferences(db);
  return toDayDTO(
    row,
    tagsByDay(db, [date]).get(date) ?? [],
    recordCountsByDay(db, [date]).get(date) ?? 0,
    prefs,
    derivedCycleDays(db, [row], prefs).get(date),
  );
}

function getDayRow(db: Db, date: string): DayRow | null {
  return (db.prepare(`SELECT * FROM days WHERE date = ?`).get(date) as unknown as DayRow) ?? null;
}

export function getDayDetail(db: Db, date: string): DayDetailDTO | null {
  const day = getDay(db, date);
  if (!day) return null;
  return { ...day, records: listRecordsForDay(db, date) };
}

export interface DayPatch {
  mood?: number | null;
  metrics?: Partial<DayMetrics>;
  note?: string | null;
  title?: string | null;
  summary?: string | null;
  tags?: string[];
}

export function updateDay(db: Db, date: string, patch: DayPatch): DayDTO | null {
  return transaction(db, () => {
    ensureDay(db, date);
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const key of ["mood", "note", "title", "summary"] as const) {
      if (patch[key] !== undefined) {
        sets.push(`${key} = ?`);
        values.push(patch[key] as string | number | null);
      }
    }
    // Anything the user sets or clears by hand is theirs from then on.
    const touched: AiField[] = patch.mood !== undefined ? ["mood"] : [];
    for (const field of METRIC_FIELDS) {
      const value = patch.metrics?.[field];
      if (value === undefined) continue;
      sets.push(`${METRIC_COLUMNS[field]} = ?`);
      values.push(typeof value === "string" && !value ? null : value);
      touched.push(field);
    }
    if (touched.length > 0) {
      const owned = userFields(getDayRow(db, date)!);
      for (const f of touched) owned.add(f);
      sets.push("user_fields = ?");
      values.push(JSON.stringify([...owned]));
    }
    if (sets.length > 0) {
      sets.push("updated_at = ?");
      values.push(Date.now(), date);
      db.prepare(`UPDATE days SET ${sets.join(", ")} WHERE date = ?`).run(...values);
    }
    if (patch.tags !== undefined) setDayTags(db, date, patch.tags);
    return getDay(db, date);
  });
}

/** Removes days that hold neither records nor anything the user typed. */
export function pruneEmptyDay(db: Db, date: string): void {
  db.prepare(
    `DELETE FROM days
      WHERE date = ?
        AND mood IS NULL AND note IS NULL AND title IS NULL AND summary IS NULL
        AND ${Object.values(METRIC_COLUMNS).map((c) => `${c} IS NULL`).join(" AND ")}
        AND NOT EXISTS (SELECT 1 FROM records WHERE day_date = ?)
        AND NOT EXISTS (SELECT 1 FROM day_tags WHERE day_date = ?)`,
  ).run(date, date, date);
}

// --- tags ----------------------------------------------------------------

function tagIdsFor(db: Db, names: string[]): string[] {
  const now = Date.now();
  const insert = db.prepare(
    `INSERT INTO tags (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT (name) DO NOTHING`,
  );
  const select = db.prepare(`SELECT id FROM tags WHERE name = ?`);
  const ids: string[] = [];
  for (const raw of names) {
    const name = normalizeTag(raw);
    if (!name) continue;
    insert.run(randomUUID(), name, now);
    const row = select.get(name) as unknown as { id: string } | undefined;
    if (row) ids.push(row.id);
  }
  return ids;
}

function placeholders(n: number): string {
  return new Array(n).fill("?").join(", ");
}

function tagsByDay(db: Db, dates: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (dates.length === 0) return out;
  const rows = db
    .prepare(
      `SELECT dt.day_date AS day_date, t.name AS name
         FROM day_tags dt JOIN tags t ON t.id = dt.tag_id
        WHERE dt.day_date IN (${placeholders(dates.length)})
        ORDER BY t.name`,
    )
    .all(...dates) as unknown as { day_date: string; name: string }[];
  for (const r of rows) {
    const list = out.get(r.day_date) ?? [];
    list.push(r.name);
    out.set(r.day_date, list);
  }
  return out;
}

function recordCountsByDay(db: Db, dates: string[]): Map<string, number> {
  const out = new Map<string, number>();
  if (dates.length === 0) return out;
  const rows = db
    .prepare(
      `SELECT day_date, COUNT(*) AS n FROM records
        WHERE day_date IN (${placeholders(dates.length)}) GROUP BY day_date`,
    )
    .all(...dates) as unknown as { day_date: string; n: number }[];
  for (const r of rows) out.set(r.day_date, r.n);
  return out;
}

function tagsByRecord(db: Db, ids: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (ids.length === 0) return out;
  const rows = db
    .prepare(
      `SELECT rt.record_id AS record_id, t.name AS name
         FROM record_tags rt JOIN tags t ON t.id = rt.tag_id
        WHERE rt.record_id IN (${placeholders(ids.length)})
        ORDER BY t.name`,
    )
    .all(...ids) as unknown as { record_id: string; name: string }[];
  for (const r of rows) {
    const list = out.get(r.record_id) ?? [];
    list.push(r.name);
    out.set(r.record_id, list);
  }
  return out;
}

export function setRecordTags(db: Db, recordId: string, names: string[]): void {
  const ids = tagIdsFor(db, names);
  db.prepare(`DELETE FROM record_tags WHERE record_id = ?`).run(recordId);
  const insert = db.prepare(
    `INSERT INTO record_tags (record_id, tag_id) VALUES (?, ?) ON CONFLICT DO NOTHING`,
  );
  for (const id of ids) insert.run(recordId, id);
}

export function setDayTags(db: Db, date: string, names: string[]): void {
  const ids = tagIdsFor(db, names);
  db.prepare(`DELETE FROM day_tags WHERE day_date = ?`).run(date);
  const insert = db.prepare(
    `INSERT INTO day_tags (day_date, tag_id) VALUES (?, ?) ON CONFLICT DO NOTHING`,
  );
  for (const id of ids) insert.run(date, id);
}

/** Adds tags to a day without removing any the user put there. */
export function addDayTags(db: Db, date: string, names: string[]): void {
  const ids = tagIdsFor(db, names);
  const insert = db.prepare(
    `INSERT INTO day_tags (day_date, tag_id) VALUES (?, ?) ON CONFLICT DO NOTHING`,
  );
  for (const id of ids) insert.run(date, id);
}

export function listTags(db: Db): TagDTO[] {
  return db
    .prepare(
      `SELECT t.name AS name,
              (SELECT COUNT(*) FROM record_tags rt WHERE rt.tag_id = t.id) AS recordCount,
              (SELECT COUNT(*) FROM day_tags dt WHERE dt.tag_id = t.id) AS dayCount
         FROM tags t
        ORDER BY recordCount + dayCount DESC, t.name`,
    )
    .all() as unknown as TagDTO[];
}

/** Days carrying a tag themselves (not through their records), newest first. */
export function listDaysWithTag(db: Db, tag: string, limit: number): DayDTO[] {
  const rows = db
    .prepare(
      `SELECT dt.day_date AS date FROM day_tags dt JOIN tags t ON t.id = dt.tag_id
        WHERE t.name = ? ORDER BY dt.day_date DESC LIMIT ?`,
    )
    .all(normalizeTag(tag), limit) as unknown as { date: string }[];
  return rows.map((r) => getDay(db, r.date)).filter((d): d is DayDTO => d !== null);
}

/** Drops tags nothing references any more, so the tag list stays honest. */
export function pruneOrphanTags(db: Db): void {
  db.exec(
    `DELETE FROM tags
      WHERE NOT EXISTS (SELECT 1 FROM record_tags WHERE tag_id = tags.id)
        AND NOT EXISTS (SELECT 1 FROM day_tags WHERE tag_id = tags.id)`,
  );
}

// --- media ---------------------------------------------------------------

function toMediaDTO(row: MediaRow): MediaDTO {
  return {
    id: row.id,
    kind: row.kind as MediaKind,
    mimeType: row.mime_type,
    originalName: row.original_name,
    sizeBytes: row.size_bytes,
    url: `/api/media/${row.id}`,
  };
}

export interface NewMedia {
  recordId: string;
  kind: MediaKind;
  relPath: string;
  mimeType: string;
  originalName: string | null;
  sizeBytes: number;
}

export function insertMedia(db: Db, m: NewMedia): string {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO media (id, record_id, kind, rel_path, mime_type, original_name, size_bytes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, m.recordId, m.kind, m.relPath, m.mimeType, m.originalName, m.sizeBytes, Date.now());
  return id;
}

export function getMedia(db: Db, id: string): MediaRow | null {
  return (db.prepare(`SELECT * FROM media WHERE id = ?`).get(id) as unknown as MediaRow) ?? null;
}

export function listMediaPathsForRecord(db: Db, recordId: string): string[] {
  return (
    db.prepare(`SELECT rel_path FROM media WHERE record_id = ?`).all(recordId) as unknown as {
      rel_path: string;
    }[]
  ).map((r) => r.rel_path);
}

function mediaByRecord(db: Db, ids: string[]): Map<string, MediaDTO[]> {
  const out = new Map<string, MediaDTO[]>();
  if (ids.length === 0) return out;
  const rows = db
    .prepare(
      `SELECT * FROM media WHERE record_id IN (${placeholders(ids.length)}) ORDER BY created_at`,
    )
    .all(...ids) as unknown as MediaRow[];
  for (const r of rows) {
    const list = out.get(r.record_id) ?? [];
    list.push(toMediaDTO(r));
    out.set(r.record_id, list);
  }
  return out;
}

// --- records -------------------------------------------------------------

function hydrateRecords(db: Db, rows: RecordRow[]): RecordDTO[] {
  const ids = rows.map((r) => r.id);
  const tags = tagsByRecord(db, ids);
  const media = mediaByRecord(db, ids);
  return rows.map((r) => ({
    id: r.id,
    dayDate: r.day_date,
    timestamp: r.timestamp,
    text: r.text,
    title: r.title,
    source: r.source as RecordSource,
    clientName: r.client_name,
    tags: tags.get(r.id) ?? [],
    media: media.get(r.id) ?? [],
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

export interface NewRecord {
  text: string;
  tags: string[];
  timestamp: number;
  source: RecordSource;
  clientName?: string | null;
  dedupeKey?: string | null;
  day: DayBoundary;
}

export function createRecord(db: Db, input: NewRecord): RecordDTO {
  return transaction(db, () => {
    const now = Date.now();
    const id = uuidv7(now);
    const dayDate = dateKeyFromTimestamp(input.timestamp, input.day);
    ensureDay(db, dayDate, now);
    db.prepare(
      `INSERT INTO records
         (id, day_date, timestamp, text, source, client_name, dedupe_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      dayDate,
      input.timestamp,
      input.text,
      input.source,
      input.clientName ?? null,
      input.dedupeKey ?? null,
      now,
      now,
    );
    setRecordTags(db, id, input.tags);
    return getRecord(db, id)!;
  });
}

export function getRecord(db: Db, id: string): RecordDTO | null {
  const row = db.prepare(`SELECT * FROM records WHERE id = ?`).get(id) as unknown as
    | RecordRow
    | undefined;
  if (!row) return null;
  return hydrateRecords(db, [row])[0]!;
}

export function findRecordByDedupeKey(db: Db, key: string): RecordDTO | null {
  const row = db.prepare(`SELECT * FROM records WHERE dedupe_key = ?`).get(key) as unknown as
    | RecordRow
    | undefined;
  return row ? hydrateRecords(db, [row])[0]! : null;
}

export function listRecordsForDay(db: Db, date: string): RecordDTO[] {
  const rows = db
    .prepare(`SELECT * FROM records WHERE day_date = ? ORDER BY timestamp ASC, id ASC`)
    .all(date) as unknown as RecordRow[];
  return hydrateRecords(db, rows);
}

export interface RecordFilter {
  from?: string;
  to?: string;
  tag?: string;
  q?: string;
  limit: number;
  cursor?: string;
}

export interface RecordPage {
  records: RecordDTO[];
  nextCursor: string | null;
}

/** Escapes user input into an FTS5 phrase query with a trailing prefix match. */
function ftsQuery(q: string): string {
  const terms = q
    .split(/\s+/)
    .map((t) => t.replace(/"/g, ""))
    .filter(Boolean)
    .map((t) => `"${t}"`);
  if (terms.length === 0) return '""';
  terms[terms.length - 1] = `${terms[terms.length - 1]}*`;
  return terms.join(" ");
}

export function listRecords(db: Db, filter: RecordFilter): RecordPage {
  const where: string[] = [];
  const values: (string | number)[] = [];

  if (filter.from) {
    where.push("r.day_date >= ?");
    values.push(filter.from);
  }
  if (filter.to) {
    where.push("r.day_date <= ?");
    values.push(filter.to);
  }
  if (filter.tag) {
    where.push(
      `EXISTS (SELECT 1 FROM record_tags rt JOIN tags t ON t.id = rt.tag_id
                WHERE rt.record_id = r.id AND t.name = ?)`,
    );
    values.push(normalizeTag(filter.tag));
  }
  if (filter.q) {
    where.push(`r.rowid IN (SELECT rowid FROM records_fts WHERE records_fts MATCH ?)`);
    values.push(ftsQuery(filter.q));
  }
  if (filter.cursor) {
    const [ts, id] = filter.cursor.split("|");
    if (ts && id) {
      where.push("(r.timestamp < ? OR (r.timestamp = ? AND r.id < ?))");
      values.push(Number(ts), Number(ts), id);
    }
  }

  const sql = `SELECT r.* FROM records r
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY r.timestamp DESC, r.id DESC
    LIMIT ?`;
  const rows = db.prepare(sql).all(...values, filter.limit + 1) as unknown as RecordRow[];

  const hasMore = rows.length > filter.limit;
  const page = hasMore ? rows.slice(0, filter.limit) : rows;
  const last = page[page.length - 1];
  return {
    records: hydrateRecords(db, page),
    nextCursor: hasMore && last ? `${last.timestamp}|${last.id}` : null,
  };
}

export interface RecordPatch {
  text?: string;
  title?: string | null;
  tags?: string[];
  timestamp?: number;
}

export interface RecordUpdateResult {
  record: RecordDTO;
  /** Days whose contents changed — both the old and new day on a re-home. */
  affectedDays: string[];
}

export function updateRecord(
  db: Db,
  id: string,
  patch: RecordPatch,
  day: DayBoundary,
): RecordUpdateResult | null {
  return transaction(db, () => {
    const existing = db.prepare(`SELECT * FROM records WHERE id = ?`).get(id) as unknown as
      | RecordRow
      | undefined;
    if (!existing) return null;

    const affected = new Set<string>([existing.day_date]);
    const sets: string[] = [];
    const values: (string | number | null)[] = [];

    if (patch.text !== undefined) {
      sets.push("text = ?");
      values.push(patch.text);
    }
    if (patch.title !== undefined) {
      sets.push("title = ?");
      values.push(patch.title);
    }
    if (patch.timestamp !== undefined && patch.timestamp !== existing.timestamp) {
      const newDay = dateKeyFromTimestamp(patch.timestamp, day);
      ensureDay(db, newDay);
      sets.push("timestamp = ?", "day_date = ?");
      values.push(patch.timestamp, newDay);
      affected.add(newDay);
    }
    if (sets.length > 0) {
      sets.push("updated_at = ?");
      values.push(Date.now(), id);
      db.prepare(`UPDATE records SET ${sets.join(", ")} WHERE id = ?`).run(...values);
    }
    if (patch.tags !== undefined) setRecordTags(db, id, patch.tags);

    // A re-homed record can leave its old day empty.
    for (const d of affected) if (d !== existing.day_date || patch.timestamp) pruneEmptyDay(db, d);

    const record = getRecord(db, id);
    return record ? { record, affectedDays: [...affected] } : null;
  });
}

export interface DeletedRecord {
  dayDate: string;
  mediaPaths: string[];
}

export function deleteRecord(db: Db, id: string): DeletedRecord | null {
  return transaction(db, () => {
    const row = db.prepare(`SELECT day_date FROM records WHERE id = ?`).get(id) as unknown as
      | { day_date: string }
      | undefined;
    if (!row) return null;
    const mediaPaths = listMediaPathsForRecord(db, id);
    db.prepare(`DELETE FROM records WHERE id = ?`).run(id);
    pruneEmptyDay(db, row.day_date);
    pruneOrphanTags(db);
    return { dayDate: row.day_date, mediaPaths };
  });
}

export function setRecordTitle(db: Db, id: string, title: string): void {
  db.prepare(`UPDATE records SET title = ?, ai_generated_at = ?, updated_at = ? WHERE id = ?`).run(
    title,
    Date.now(),
    Date.now(),
    id,
  );
}

export function setDaySummary(
  db: Db,
  date: string,
  data: { title: string; summary: string; tags: string[] },
): void {
  transaction(db, () => {
    db.prepare(
      `UPDATE days SET title = ?, summary = ?, ai_generated_at = ?, updated_at = ? WHERE date = ?`,
    ).run(data.title, data.summary, Date.now(), Date.now(), date);
    addDayTags(db, date, data.tags);
  });
}

/**
 * Writes what the day summary job extracted. Fields the user set or cleared by
 * hand are left alone; every other asked-for field takes the new value, so a
 * value whose source record was deleted goes away on the next run.
 */
export function applyAiMetrics(
  db: Db,
  date: string,
  extracted: Partial<Record<AiField, number | string | null>>,
  asked: AiField[],
  sources: Partial<Record<AiField, string[]>> = {},
): void {
  const row = getDayRow(db, date);
  if (!row) return;
  const owned = userFields(row);
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  const keptSources: Partial<Record<AiField, string[]>> = {};
  for (const field of asked) {
    if (owned.has(field)) continue;
    const raw = extracted[field] ?? null;
    const value = typeof raw === "string" && !raw.trim() ? null : raw;
    sets.push(`${AI_COLUMNS[field]} = ?`);
    values.push(value);
    if (value !== null && sources[field]?.length) keptSources[field] = sources[field];
  }
  sets.push("metric_sources = ?", "metrics_extracted_at = ?", "updated_at = ?");
  values.push(JSON.stringify(keptSources), Date.now(), Date.now(), date);
  db.prepare(`UPDATE days SET ${sets.join(", ")} WHERE date = ?`).run(...values);
}

/** Fields the user has set or cleared by hand. */
export function userOwnedFields(db: Db, date: string): AiField[] {
  const row = getDayRow(db, date);
  return row ? [...userFields(row)] : [];
}

/** The values the user set by hand, so the job can read them as context. */
export function userMetrics(db: Db, date: string): Partial<Record<AiField, number | string>> {
  const row = getDayRow(db, date);
  if (!row) return {};
  const out: Partial<Record<AiField, number | string>> = {};
  for (const field of userFields(row)) {
    const value = row[AI_COLUMNS[field]];
    if (value !== null) out[field] = value as number | string;
  }
  return out;
}

// --- preferences ---------------------------------------------------------

export interface Preferences {
  trackCycle: boolean;
  aiEntryTitles: boolean;
  aiDaySummaries: boolean;
  aiAutoMetrics: boolean;
}

interface PreferencesRow {
  track_cycle: number;
  ai_entry_titles: number;
  ai_day_summaries: number;
  ai_auto_metrics: number;
}

/**
 * The row only exists once something has been written, so the defaults live
 * here as well as in the schema: the AI switches read on, cycle tracking off.
 */
export function getPreferences(db: Db): Preferences {
  const row = db
    .prepare(
      `SELECT track_cycle, ai_entry_titles, ai_day_summaries, ai_auto_metrics
         FROM preferences WHERE id = 1`,
    )
    .get() as unknown as PreferencesRow | undefined;
  return {
    trackCycle: row?.track_cycle === 1,
    aiEntryTitles: row ? row.ai_entry_titles === 1 : true,
    aiDaySummaries: row ? row.ai_day_summaries === 1 : true,
    aiAutoMetrics: row ? row.ai_auto_metrics === 1 : true,
  };
}

export function updatePreferences(db: Db, patch: Partial<Preferences>): Preferences {
  const next = { ...getPreferences(db), ...patch };
  // Every column is written on every update: an insert that named only the
  // column being patched would reset the others to their schema defaults.
  db.prepare(
    `INSERT INTO preferences
       (id, track_cycle, ai_entry_titles, ai_day_summaries, ai_auto_metrics, updated_at)
     VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       track_cycle      = excluded.track_cycle,
       ai_entry_titles  = excluded.ai_entry_titles,
       ai_day_summaries = excluded.ai_day_summaries,
       ai_auto_metrics  = excluded.ai_auto_metrics,
       updated_at       = excluded.updated_at`,
  ).run(
    next.trackCycle ? 1 : 0,
    next.aiEntryTitles ? 1 : 0,
    next.aiDaySummaries ? 1 : 0,
    next.aiAutoMetrics ? 1 : 0,
    Date.now(),
  );
  return next;
}

export function storageUsage(db: Db): { files: number; bytes: number } {
  const row = db
    .prepare(`SELECT COUNT(*) AS files, COALESCE(SUM(size_bytes), 0) AS bytes FROM media`)
    .get() as unknown as { files: number; bytes: number };
  return { files: row.files, bytes: row.bytes };
}
