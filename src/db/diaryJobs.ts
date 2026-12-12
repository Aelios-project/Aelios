import { newId } from "../utils/ids";
import { nowIso } from "../utils/time";

export type DiaryJobStatus = "queued" | "running" | "ok" | "skipped" | "error";
export type DiaryJobPhase = "queued" | "segmenting" | "merging" | "done";
export type DiaryJobTrigger = "cron" | "manual" | "backfill";

export const DIARY_JOB_STALE_MS = 20 * 60_000;
const DIARY_JOB_UNLEASED_RECOVER_MS = 5 * 60_000;
// Recovery only resumes recent jobs; older stuck jobs are left to stale_timeout so they cannot loop or rewrite old diaries.
const DIARY_JOB_RECOVERY_MAX_AGE_MS = 48 * 60 * 60_000;
const DIARY_JOB_LEASE_MS = 16 * 60_000;
const ACTIVE = "status IN ('queued', 'running')";
const CLEAR_LEASE = "lease_token=NULL, lease_until=NULL";
const CLEAR_CHECKPOINT = "segment_notes_json=NULL, known_message_ids_json=NULL, existing_draft_json=NULL";

export interface DiaryJobRow {
  id: string;
  namespace: string;
  date_label: string;
  phase: DiaryJobPhase;
  status: DiaryJobStatus;
  trigger: DiaryJobTrigger;
  lease_token: string | null;
  lease_until: string | null;
  segment_count: number | null;
  completed_segments: number;
  segment_notes_json: string | null;
  known_message_ids_json: string | null;
  existing_draft_json: string | null;
  title: string | null;
  reason: string | null;
  error: string | null;
  model: string | null;
  message_count: number | null;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
}

interface DiaryJobLease {
  id: string;
  leaseToken: string;
}

interface DiaryJobCheckpoint extends DiaryJobLease {
  segmentCount: number;
  completedSegments: number;
  notes: readonly unknown[];
  knownMessageIds: string[];
  existingDraft: { title: string; summary: string; updated_at: string } | null;
  messageCount: number;
  model: string;
}

const PUBLIC_COLUMNS = `id, namespace, date_label, phase, status, trigger, segment_count, completed_segments,
  title, reason, error, model, message_count, started_at, updated_at, finished_at`;

type PublicDiaryJob = Omit<DiaryJobRow, "lease_token" | "lease_until" | "segment_notes_json" | "known_message_ids_json" | "existing_draft_json">;

function staleCutoff(now = Date.now()): string {
  return new Date(now - DIARY_JOB_STALE_MS).toISOString();
}

export function describeDiaryJob(job: PublicDiaryJob, now = Date.now()) {
  const { id, namespace, date_label, phase, status, trigger, segment_count, completed_segments,
    title, reason, error, model, message_count, started_at, updated_at, finished_at } = job;
  return {
    id, namespace, date_label, phase, status, trigger, segment_count, completed_segments,
    title, reason, error, model, message_count, started_at, updated_at, finished_at,
    stale: (status === "queued" || status === "running") && updated_at <= staleCutoff(now)
  };
}

export async function insertQueuedDiaryJob(db: D1Database, input: {
  namespace: string; dateLabel: string; trigger: DiaryJobTrigger;
}): Promise<string | null> {
  const { namespace, dateLabel, trigger } = input;
  const id = newId("dyj");
  const now = nowIso();
  const cutoff = staleCutoff();
  const [, inserted] = await db.batch([
    db.prepare(`UPDATE diary_jobs SET status='error', phase='done', reason='stale_timeout',
      updated_at=?, finished_at=?, ${CLEAR_LEASE}, ${CLEAR_CHECKPOINT}
      WHERE namespace=? AND date_label=? AND ${ACTIVE} AND updated_at <= ?`)
      .bind(now, now, namespace, dateLabel, cutoff),
    db.prepare(`INSERT INTO diary_jobs (id, namespace, date_label, trigger, started_at, updated_at)
      SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (
        SELECT 1 FROM diary_jobs WHERE namespace=? AND date_label=? AND ${ACTIVE}
      )`).bind(id, namespace, dateLabel, trigger, now, now, namespace, dateLabel)
  ]);
  return inserted.meta.changes === 1 ? id : null;
}

export function findActiveDiaryJob(db: D1Database, namespace: string, dateLabel: string) {
  return db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM diary_jobs
    WHERE namespace=? AND date_label=? AND ${ACTIVE} AND updated_at > ? LIMIT 1`)
    .bind(namespace, dateLabel, staleCutoff()).first<PublicDiaryJob>();
}

export function getDiaryJob(db: D1Database, input: { id: string; namespace: string }) {
  return db.prepare("SELECT * FROM diary_jobs WHERE id=? AND namespace=?")
    .bind(input.id, input.namespace).first<DiaryJobRow>();
}

export async function listRecentDiaryJobs(db: D1Database, input: { namespace: string; limit: number }) {
  const { results } = await db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM diary_jobs
    WHERE namespace=? ORDER BY (${ACTIVE} AND updated_at > ?) DESC, started_at DESC, id DESC LIMIT ?`)
    .bind(input.namespace, staleCutoff(), Math.min(Math.max(Math.floor(input.limit), 1), 30)).all<PublicDiaryJob>();
  return results;
}

export async function listActiveDiaryJobDates(db: D1Database, namespace: string): Promise<string[]> {
  const { results } = await db.prepare(`SELECT DISTINCT date_label FROM diary_jobs
    WHERE namespace=? AND ${ACTIVE} AND updated_at > ? ORDER BY date_label`)
    .bind(namespace, staleCutoff()).all<{ date_label: string }>();
  return results.map(row => row.date_label);
}

function diaryWakeupCursorName(id: string): string {
  return `diary_wakeup:${id}`;
}

export async function reserveDiaryJobWakeup(db: D1Database, input: {
  id: string; marker: string; expiresAt: string; now: string;
}): Promise<boolean> {
  // The cursor timestamp is an expiry so a lost send cannot suppress all future wakeups.
  const result = await db.prepare(`INSERT INTO processing_cursors (name, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
    WHERE value<>excluded.value OR updated_at<=?`)
    .bind(diaryWakeupCursorName(input.id), input.marker, input.expiresAt, input.now).run();
  return result.meta.changes === 1;
}

export function bindClearDiaryJobWakeup(db: D1Database, id: string): D1PreparedStatement {
  return db.prepare("DELETE FROM processing_cursors WHERE name=?").bind(diaryWakeupCursorName(id));
}

export async function clearDiaryJobWakeup(db: D1Database, id: string, reservation?: {
  marker: string; expiresAt: string;
}): Promise<void> {
  await (reservation
    ? db.prepare("DELETE FROM processing_cursors WHERE name=? AND value=? AND updated_at=?")
      .bind(diaryWakeupCursorName(id), reservation.marker, reservation.expiresAt)
    : bindClearDiaryJobWakeup(db, id)).run();
}

const RECOVERABLE = `${ACTIVE} AND phase<>'done' AND ((lease_until IS NOT NULL AND lease_until<=?)
  OR (lease_until IS NULL AND updated_at<=?)) AND started_at>?`;

function recoverableBindings(now: number): string[] {
  return [new Date(now).toISOString(), new Date(now - DIARY_JOB_UNLEASED_RECOVER_MS).toISOString(),
    new Date(now - DIARY_JOB_RECOVERY_MAX_AGE_MS).toISOString()];
}

export async function listRecoverableDiaryJobs(db: D1Database, input: {
  namespace?: string; limit?: number; now?: number;
}): Promise<DiaryJobRow[]> {
  const now = input.now ?? Date.now();
  const scope = input.namespace === undefined ? [] : [input.namespace];
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 20), 1), 50);
  const { results } = await db.prepare(`SELECT * FROM diary_jobs WHERE ${RECOVERABLE}
    ${scope.length ? "AND namespace=?" : ""} ORDER BY updated_at, id LIMIT ?`)
    .bind(...recoverableBindings(now), ...scope, limit)
    .all<DiaryJobRow>();
  return results;
}

export async function requeueExpiredDiaryJob(db: D1Database, input: {
  id: string; expectedUpdatedAt: string; now: number;
}): Promise<boolean> {
  const result = await db.prepare(`UPDATE diary_jobs SET status='queued', ${CLEAR_LEASE}, updated_at=?
    WHERE id=? AND updated_at=? AND ${RECOVERABLE}`)
    .bind(new Date(input.now).toISOString(), input.id, input.expectedUpdatedAt, ...recoverableBindings(input.now)).run();
  return result.meta.changes === 1;
}

export async function restoreRequeuedDiaryJobTimestamp(db: D1Database, input: {
  id: string; requeuedAt: string; now: number;
}): Promise<void> {
  // Retry on the next sweep while keeping the checkpoint active for nightly backfill.
  const retryableAt = new Date(input.now - DIARY_JOB_UNLEASED_RECOVER_MS).toISOString();
  await db.prepare(`UPDATE diary_jobs SET updated_at=? WHERE id=? AND status='queued'
    AND lease_token IS NULL AND updated_at=?`).bind(retryableAt, input.id, input.requeuedAt).run();
}

export async function claimDiaryJobLease(db: D1Database, input: DiaryJobLease & {
  stage: "segment" | "merge";
}): Promise<boolean> {
  const now = nowIso();
  const merge = input.stage === "merge";
  const result = await db.prepare(`UPDATE diary_jobs SET status='running', phase=?, lease_token=?, lease_until=?, updated_at=?
    WHERE id=? AND ${ACTIVE} AND (lease_until IS NULL OR lease_until <= ?)
      AND ${merge ? "phase='merging'" : "phase IN ('queued', 'segmenting')"}`)
    .bind(merge ? "merging" : "segmenting", input.leaseToken, new Date(Date.now() + DIARY_JOB_LEASE_MS).toISOString(),
      now, input.id, now).run();
  return result.meta.changes === 1;
}

async function saveCheckpoint(db: D1Database, input: DiaryJobCheckpoint, phase: "segmenting" | "merging") {
  const holdLease = phase === "segmenting";
  const result = await db.prepare(`UPDATE diary_jobs SET phase=?, lease_token=?, lease_until=?, updated_at=?,
    segment_count=?, completed_segments=?, segment_notes_json=?, known_message_ids_json=?, existing_draft_json=?,
    message_count=?, model=? WHERE id=? AND lease_token=? AND status='running' AND phase='segmenting'`)
    .bind(phase, holdLease ? input.leaseToken : null, holdLease ? new Date(Date.now() + DIARY_JOB_LEASE_MS).toISOString() : null,
      nowIso(), input.segmentCount, input.completedSegments, JSON.stringify(input.notes), JSON.stringify(input.knownMessageIds),
      JSON.stringify(input.existingDraft), input.messageCount, input.model, input.id, input.leaseToken).run();
  return result.meta.changes === 1;
}

export function saveDiaryJobSegmentProgress(db: D1Database, input: DiaryJobCheckpoint) {
  return saveCheckpoint(db, input, "segmenting");
}

export function markDiaryJobMerging(db: D1Database, input: DiaryJobCheckpoint) {
  return saveCheckpoint(db, input, "merging");
}

export async function releaseDiaryJobLease(db: D1Database, input: DiaryJobLease): Promise<boolean> {
  const result = await db.prepare(`UPDATE diary_jobs SET ${CLEAR_LEASE}, updated_at=?
    WHERE id=? AND lease_token=? AND status='running'`)
    .bind(nowIso(), input.id, input.leaseToken).run();
  return result.meta.changes === 1;
}

interface DiaryJobFinish extends DiaryJobLease {
  status: "ok" | "skipped" | "error";
  reason?: string;
  error?: string;
  title?: string;
  model?: string;
  messageCount?: number;
  segmentCount?: number;
}

export function bindFinishDiaryJob(db: D1Database, input: DiaryJobFinish): D1PreparedStatement {
  const now = nowIso();
  return db.prepare(`UPDATE diary_jobs SET phase='done', status=?, reason=?, error=?, title=?,
    model=COALESCE(?, model), message_count=COALESCE(?, message_count), segment_count=COALESCE(?, segment_count),
    updated_at=?, finished_at=?, ${CLEAR_LEASE}, ${CLEAR_CHECKPOINT}
    WHERE id=? AND lease_token=? AND status='running'`)
    .bind(input.status, input.reason ?? null, input.error ?? null, input.title ?? null, input.model ?? null,
      input.messageCount ?? null, input.segmentCount ?? null, now, now, input.id, input.leaseToken);
}

export async function finishDiaryJob(db: D1Database, input: DiaryJobFinish): Promise<boolean> {
  const result = await bindFinishDiaryJob(db, input).run();
  if (result.meta.changes === 1) await clearDiaryJobWakeup(db, input.id);
  return result.meta.changes === 1;
}

const DIARY_REVOCATION_CHECK = `SELECT 1 FROM json_each(?) j JOIN memory_revocations r
  ON r.namespace=? AND r.ref=j.value`;

export async function hasRevokedDiaryInputs(db: D1Database, namespace: string, refs: string[]): Promise<boolean> {
  return Boolean(await db.prepare(`${DIARY_REVOCATION_CHECK} LIMIT 1`).bind(JSON.stringify(refs), namespace).first());
}

export function bindDiaryWriteGuard(db: D1Database, input: DiaryJobLease & {
  namespace: string; dateLabel: string; refs: string[]; rebuild?: boolean;
}): D1PreparedStatement {
  return db.prepare(`SELECT CASE WHEN EXISTS (
      SELECT 1 FROM diary_jobs WHERE id=? AND lease_token=? AND status='running' AND lease_until>?
    ) AND NOT EXISTS (${DIARY_REVOCATION_CHECK}) AND NOT EXISTS (
      SELECT 1 FROM daily_log WHERE namespace=? AND date=? AND needs_rebuild=1 AND ?=0
    ) THEN 1 ELSE json('diary write precondition failed') END`)
    .bind(input.id, input.leaseToken, nowIso(), JSON.stringify(input.refs), input.namespace,
      input.namespace, input.dateLabel, input.rebuild ? 1 : 0);
}

export async function failQueuedDiaryJob(db: D1Database, input: { id: string; reason: string; error: string }): Promise<boolean> {
  const now = nowIso();
  const result = await db.prepare(`UPDATE diary_jobs SET phase='done', status='error', reason=?, error=?, updated_at=?, finished_at=?
    WHERE id=? AND status='queued'`).bind(input.reason, input.error, now, now, input.id).run();
  if (result.meta.changes === 1) await clearDiaryJobWakeup(db, input.id);
  return result.meta.changes === 1;
}
