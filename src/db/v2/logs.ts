import { nowIso } from "../../utils/time";
import { parseStringArray } from "../../utils/parse";
import { neutralizeMemoryTags } from "../../utils/sanitize";

// Diary titles and summaries are written by the gateway's own model from chat (daily, weekly, monthly): forged
// system tags are neutralized on the way into the table. Lossless; read_diary and recall escape again on the way out.

// =====================================================================
// 昨天日志 daily_log (dream 每天写一条，boot 读"昨天")
// =====================================================================

export interface DailyLogRow {
  namespace: string;
  date: string;
  title: string;
  summary: string;
  input_refs?: string[];
  context_refs?: string[];
  source_message_ids: string[];
  updated_at: string;
}

function readSourceMessageIds(value: unknown): string[] {
  return parseStringArray(value);
}

type DailyLogDbRow = {
  namespace: string;
  date: string;
  title: string;
  summary: string;
  input_refs?: string | null;
  context_refs?: string | null;
  source_message_ids?: string | null;
  updated_at: string;
};

function mapDailyLog(row: DailyLogDbRow): DailyLogRow {
  return {
    namespace: row.namespace,
    date: row.date,
    title: row.title,
    summary: row.summary,
    ...(row.input_refs ? {input_refs: parseStringArray(row.input_refs)} : {}),
    ...(row.context_refs ? {context_refs: parseStringArray(row.context_refs)} : {}),
    source_message_ids: readSourceMessageIds(row.source_message_ids),
    updated_at: row.updated_at
  };
}

export async function getDailyLog(
  db: D1Database,
  input: { namespace: string; date: string; includeInputs?: boolean }
): Promise<DailyLogRow | null> {
  const row = await db
    .prepare(`SELECT namespace, date, title, summary, source_message_ids, updated_at${input.includeInputs ? ",input_refs,context_refs" : ""} FROM daily_log WHERE namespace = ? AND date = ? AND needs_rebuild = 0`)
    .bind(input.namespace, input.date)
    .first<DailyLogDbRow>();
  return row ? mapDailyLog(row) : null;
}

export interface DailyLogWrite {
  namespace: string;
  date: string;
  title: string;
  summary: string;
  rebuild?: boolean;
  contextRefs?: string[];
  sourceMessageIds?: string[];
  housekeepingDraft?: boolean;
}

function dailySourceIds(input: DailyLogWrite): string[] {
  return [...new Set((input.sourceMessageIds ?? []).filter(Boolean))];
}

export function bindUpsertDailyLog(db: D1Database, input: DailyLogWrite, updatedAt = nowIso()): D1PreparedStatement {
  const sourceMessageIds = dailySourceIds(input);
  return db
    .prepare(
      `INSERT INTO daily_log (namespace, date, title, summary, source_message_ids, updated_at, input_refs, context_refs) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(namespace, date) DO UPDATE SET
         title = excluded.title,
         summary = excluded.summary,
         source_message_ids = excluded.source_message_ids,
         needs_rebuild = 0, context_refs = excluded.context_refs, input_refs = excluded.input_refs,
         updated_at = excluded.updated_at WHERE (daily_log.needs_rebuild=0 OR ?=1)
           AND (?=0 OR NOT EXISTS (SELECT 1 FROM memory_events
             WHERE id='evt_dream_followup:' || excluded.namespace || ':' || excluded.date
               AND namespace=excluded.namespace AND json_valid(payload_json)
               AND json_extract(payload_json, '$.diary.status')='written'))`
    )
    .bind(input.namespace, input.date, neutralizeMemoryTags(input.title), neutralizeMemoryTags(input.summary), JSON.stringify(sourceMessageIds), updatedAt,
      JSON.stringify(sourceMessageIds.map(id => `message:${id}`)), JSON.stringify(input.contextRefs ?? []),
      input.rebuild ? 1 : 0, input.housekeepingDraft ? 1 : 0);
}

export async function upsertDailyLog(db: D1Database, input: DailyLogWrite): Promise<DailyLogRow> {
  const now = nowIso();
  await bindUpsertDailyLog(db, input, now).run();
  return {
    namespace: input.namespace,
    date: input.date,
    title: input.title,
    summary: input.summary,
    source_message_ids: dailySourceIds(input),
    updated_at: now
  };
}

export async function listDailyLogsInRange(
  db: D1Database,
  input: { namespace: string; startDate: string; endDate: string }
): Promise<DailyLogRow[]> {
  const result = await db
    .prepare(
      `SELECT namespace, date, title, summary, source_message_ids, updated_at
       FROM daily_log
       WHERE namespace = ? AND needs_rebuild = 0
         AND date >= ?
         AND date <= ?
       ORDER BY date ASC`
    )
    .bind(input.namespace, input.startDate, input.endDate)
    .all<DailyLogDbRow>();
  return (result.results ?? []).map(mapDailyLog);
}

// 每篇日记挂的原文里还有几条没被保留期清掉，按日期返回。后台用它说清"能溯源"还是"原文已清理"。
export async function countKeptDiarySources(
  db: D1Database,
  input: { namespace: string; startDate: string; endDate: string }
): Promise<Map<string, number>> {
  const result = await db
    .prepare(
      `SELECT d.date AS date, COUNT(DISTINCT m.id) AS kept
       FROM daily_log d,
         json_each(CASE WHEN json_valid(d.source_message_ids) THEN d.source_message_ids ELSE '[]' END) j
       JOIN messages m ON m.namespace = d.namespace AND m.id = j.value
       WHERE d.namespace = ? AND d.date >= ? AND d.date <= ?
       GROUP BY d.date`
    )
    .bind(input.namespace, input.startDate, input.endDate)
    .all<{ date: string; kept: number }>();
  return new Map((result.results ?? []).map((row) => [row.date, Number(row.kept) || 0]));
}

export async function listRecentDailyLogs(
  db: D1Database,
  input: { namespace: string; limit: number }
): Promise<DailyLogRow[]> {
  const limit = Math.min(Math.max(Math.floor(input.limit), 1), 100);
  const result = await db
    .prepare(
      `SELECT namespace, date, title, summary, source_message_ids, updated_at
       FROM daily_log
       WHERE namespace = ? AND needs_rebuild = 0
       ORDER BY date DESC
       LIMIT ?`
    )
    .bind(input.namespace, limit)
    .all<DailyLogDbRow>();
  return (result.results ?? []).map(mapDailyLog);
}

export async function listDailyLogDatesBefore(
  db: D1Database,
  input: { namespace: string; beforeDate: string }
): Promise<string[]> {
  const result = await db
    .prepare(
      `SELECT date
       FROM daily_log
       WHERE namespace = ? AND needs_rebuild = 0
         AND date < ?
       ORDER BY date ASC`
    )
    .bind(input.namespace, input.beforeDate)
    .all<{ date: string }>();
  return (result.results ?? []).map((row) => row.date);
}

export interface WeeklyLogRow {
  namespace: string;
  week: string;
  start_date: string;
  end_date: string;
  title: string;
  summary: string;
  source_days: number;
  updated_at: string;
}

export async function listRecentWeeklyLogs(
  db: D1Database,
  input: { namespace: string; limit: number }
): Promise<WeeklyLogRow[]> {
  const limit = Math.min(Math.max(Math.floor(input.limit), 1), 100);
  const result = await db
    .prepare(
      `SELECT namespace, week, start_date, end_date, title, summary, source_days, updated_at
       FROM weekly_log
       WHERE namespace = ?
       ORDER BY week DESC
       LIMIT ?`
    )
    .bind(input.namespace, limit)
    .all<WeeklyLogRow>();
  return result.results ?? [];
}

export async function getWeeklyLog(
  db: D1Database,
  input: { namespace: string; week: string }
): Promise<WeeklyLogRow | null> {
  const row = await db
    .prepare(
      `SELECT namespace, week, start_date, end_date, title, summary, source_days, updated_at
       FROM weekly_log
       WHERE namespace = ? AND week = ?`
    )
    .bind(input.namespace, input.week)
    .first<WeeklyLogRow>();
  return row ?? null;
}

export function bindUpsertWeeklyLogStatement(
  db: D1Database,
  input: {
    namespace: string;
    week: string;
    startDate: string;
    endDate: string;
    title: string;
    summary: string;
    sourceDays: number;
  }
): D1PreparedStatement {
  const now = nowIso();
  return db
    .prepare(
      `INSERT INTO weekly_log (namespace, week, start_date, end_date, title, summary, source_days, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(namespace, week) DO UPDATE SET
         start_date = excluded.start_date,
         end_date = excluded.end_date,
         title = excluded.title,
         summary = excluded.summary,
         source_days = excluded.source_days,
         updated_at = excluded.updated_at`
    )
    .bind(
      input.namespace,
      input.week,
      input.startDate,
      input.endDate,
      neutralizeMemoryTags(input.title),
      neutralizeMemoryTags(input.summary),
      input.sourceDays,
      now
    );
}

export async function upsertWeeklyLog(
  db: D1Database,
  input: {
    namespace: string;
    week: string;
    startDate: string;
    endDate: string;
    title: string;
    summary: string;
    sourceDays: number;
  }
): Promise<WeeklyLogRow> {
  const now = nowIso();
  await bindUpsertWeeklyLogStatement(db, input).run();
  return {
    namespace: input.namespace,
    week: input.week,
    start_date: input.startDate,
    end_date: input.endDate,
    title: input.title,
    summary: input.summary,
    source_days: input.sourceDays,
    updated_at: now
  };
}

export function bindDeleteDailyLogsInRangeStatement(
  db: D1Database,
  input: { namespace: string; startDate: string; endDate: string }
): D1PreparedStatement {
  return db
    .prepare(
      `DELETE FROM daily_log
       WHERE namespace = ? AND needs_rebuild=0
         AND date >= ?
         AND date <= ?`
    )
    .bind(input.namespace, input.startDate, input.endDate);
}

export async function deleteDailyLogsInRange(
  db: D1Database,
  input: { namespace: string; startDate: string; endDate: string }
): Promise<number> {
  const result = await bindDeleteDailyLogsInRangeStatement(db, input).run();
  return result.meta.changes ?? 0;
}

export interface MonthlyLogRow {
  namespace: string;
  month: string;
  title: string;
  summary: string;
  source_week_count: number;
  created_at: string;
  updated_at: string;
}

export async function listRecentMonthlyLogs(
  db: D1Database,
  input: { namespace: string; limit: number }
): Promise<MonthlyLogRow[]> {
  const limit = Math.min(Math.max(Math.floor(input.limit), 1), 100);
  const result = await db
    .prepare(
      `SELECT namespace, month, title, summary, source_week_count, created_at, updated_at
       FROM monthly_log
       WHERE namespace = ?
       ORDER BY month DESC
       LIMIT ?`
    )
    .bind(input.namespace, limit)
    .all<MonthlyLogRow>();
  return result.results ?? [];
}

export async function getMonthlyLog(
  db: D1Database,
  input: { namespace: string; month: string }
): Promise<MonthlyLogRow | null> {
  const row = await db
    .prepare(
      `SELECT namespace, month, title, summary, source_week_count, created_at, updated_at
       FROM monthly_log
       WHERE namespace = ? AND month = ?`
    )
    .bind(input.namespace, input.month)
    .first<MonthlyLogRow>();
  return row ?? null;
}

export async function listWeeklyLogsBeforeStartDate(
  db: D1Database,
  input: { namespace: string; beforeStartDate: string }
): Promise<WeeklyLogRow[]> {
  const result = await db
    .prepare(
      `SELECT namespace, week, start_date, end_date, title, summary, source_days, updated_at
       FROM weekly_log
       WHERE namespace = ?
         AND start_date < ?
       ORDER BY start_date ASC`
    )
    .bind(input.namespace, input.beforeStartDate)
    .all<WeeklyLogRow>();
  return result.results ?? [];
}

export function bindUpsertMonthlyLogStatement(
  db: D1Database,
  input: {
    namespace: string;
    month: string;
    title: string;
    summary: string;
    sourceWeekCount: number;
    createdAt?: string;
  }
): D1PreparedStatement {
  const now = nowIso();
  const createdAt = input.createdAt ?? now;
  return db
    .prepare(
      `INSERT INTO monthly_log (namespace, month, title, summary, source_week_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(namespace, month) DO UPDATE SET
         title = excluded.title,
         summary = excluded.summary,
         source_week_count = excluded.source_week_count,
         updated_at = excluded.updated_at`
    )
    .bind(
      input.namespace,
      input.month,
      neutralizeMemoryTags(input.title),
      neutralizeMemoryTags(input.summary),
      input.sourceWeekCount,
      createdAt,
      now
    );
}

export function bindDeleteWeeklyLogsByWeeksStatement(
  db: D1Database,
  input: { namespace: string; weeks: string[] }
): D1PreparedStatement[] {
  if (input.weeks.length === 0) return [];
  const placeholders = input.weeks.map(() => "?").join(", ");
  return [
    db
      .prepare(
        `DELETE FROM weekly_log
         WHERE namespace = ?
           AND week IN (${placeholders})`
      )
      .bind(input.namespace, ...input.weeks)
  ];
}

// =====================================================================
// 并入月记的周 folded_week (月记删掉 weekly_log 后留的记号，周记队列靠它跳过)
// =====================================================================

export interface FoldedWeekRow {
  namespace: string;
  week: string;
  month: string;
  start_date: string;
  end_date: string;
  folded_at: string;
}

export function bindRecordFoldedWeeksStatements(
  db: D1Database,
  input: {
    namespace: string;
    month: string;
    weeks: Array<{ week: string; start_date: string; end_date: string }>;
  }
): D1PreparedStatement[] {
  const now = nowIso();
  return input.weeks.map((row) =>
    db
      .prepare(
        `INSERT INTO folded_week (namespace, week, month, start_date, end_date, folded_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(namespace, week) DO UPDATE SET
           month = excluded.month,
           start_date = excluded.start_date,
           end_date = excluded.end_date,
           folded_at = excluded.folded_at`
      )
      .bind(input.namespace, row.week, input.month, row.start_date, row.end_date, now)
  );
}

export async function getFoldedWeek(
  db: D1Database,
  input: { namespace: string; week: string }
): Promise<FoldedWeekRow | null> {
  const row = await db
    .prepare(
      `SELECT namespace, week, month, start_date, end_date, folded_at
       FROM folded_week
       WHERE namespace = ? AND week = ?`
    )
    .bind(input.namespace, input.week)
    .first<FoldedWeekRow>();
  return row ?? null;
}

/** Weeks that need no new weekly summary: they have one, or a monthly summary absorbed theirs. */
export async function listSettledWeeks(db: D1Database, input: { namespace: string }): Promise<Set<string>> {
  const result = await db
    .prepare(
      `SELECT week FROM weekly_log WHERE namespace = ?
       UNION
       SELECT week FROM folded_week WHERE namespace = ?`
    )
    .bind(input.namespace, input.namespace)
    .all<{ week: string }>();
  return new Set((result.results ?? []).map((row) => row.week));
}
