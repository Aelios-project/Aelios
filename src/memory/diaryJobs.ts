import {
  bindClearDiaryJobWakeup,
  bindDiaryWriteGuard,
  bindFinishDiaryJob,
  claimDiaryJobLease,
  clearDiaryJobWakeup,
  type DiaryJobRow,
  type DiaryJobTrigger,
  describeDiaryJob,
  failQueuedDiaryJob,
  findActiveDiaryJob,
  finishDiaryJob,
  getDiaryJob,
  hasRevokedDiaryInputs,
  insertQueuedDiaryJob,
  listRecoverableDiaryJobs,
  markDiaryJobMerging,
  releaseDiaryJobLease,
  requeueExpiredDiaryJob,
  reserveDiaryJobWakeup,
  restoreRequeuedDiaryJobTimestamp,
  saveDiaryJobSegmentProgress
} from "../db/diaryJobs";
import { bindRecordDreamFollowup, type DreamFollowup, recordDreamFollowup } from "../db/dreamFollowup";
import { bindUpsertDailyLog } from "../db/v2/logs";
import type { DiaryWriteQueueMessage, Env } from "../types";
import { newId } from "../utils/ids";
import {
  type DiaryCommit, type DiarySegmentNote, type DiaryWriterStats, isDiaryWriterEnabled, prepareDiaryContext,
  runDiaryMergeStep, runDiarySegmentsStep, runDiaryWriter, writeDiaryInOneCall
} from "./diaryWriter";
import { DREAM_BACKGROUND_BUDGET_MS } from "./dream/nightly";
import { DREAM_MODEL_TIMEOUT_MS } from "./dream/modelCall";
import { loadSpeakersForNamespace } from "./speakers";

// Cloudflare Queues caps delaySeconds at 12 hours.
const MAX_QUEUE_DELAY_SECONDS = 43_200;
const LEASE_WAKEUP_BUFFER_SECONDS = 5;

interface DiaryDate {
  namespace: string;
  dateLabel: string;
}

interface DiaryLease extends DiaryDate {
  id: string;
  leaseToken: string;
}

interface DiaryJobOptions {
  deadlineAt?: number;
  retryDelayMs?: number;
  maxMergeAttempts?: number;
}

type PublicDiaryJob = ReturnType<typeof describeDiaryJob>;

type EnqueueResult =
  | { ok: true; alreadyActive: false; jobId: string }
  | { ok: true; alreadyActive: true; job: PublicDiaryJob | null }
  | { ok: false; status: 503; error: string; jobId?: string };

async function recordDiaryState(env: Env, { namespace, dateLabel }: DiaryDate, state: NonNullable<DreamFollowup["diary"]>) {
  try {
    await recordDreamFollowup(env.DB, namespace, dateLabel, "diary", state, { preserveWrittenDiary: true });
  } catch (error) {
    console.error("diary_job: status could not be saved", { namespace, dateLabel, status: state.status, error });
  }
}

export async function enqueueDiaryJob(env: Env, input: DiaryDate & { trigger: DiaryJobTrigger }): Promise<EnqueueResult> {
  const queue = env.MEMORY_QUEUE;
  if (!queue) return { ok: false, status: 503, error: "Background diary writing requires MEMORY_QUEUE" };
  const jobId = await insertQueuedDiaryJob(env.DB, input);
  if (!jobId) {
    const active = await findActiveDiaryJob(env.DB, input.namespace, input.dateLabel);
    return { ok: true, alreadyActive: true, job: active && describeDiaryJob(active) };
  }

  await recordDiaryState(env, input, { status: "queued" });
  try {
    await queue.send({ type: "diary_write", jobId, stage: "segment", ...input });
    return { ok: true, alreadyActive: false, jobId };
  } catch (error) {
    console.error("diary_job: enqueue failed", { jobId, ...input, error });
    const reason = "enqueue_failed";
    const detail = "Queue acceptance failed. Check the job status before retrying.";
    try {
      if (await failQueuedDiaryJob(env.DB, { id: jobId, reason, error: detail })) {
        await recordDiaryState(env, input, { status: "failed", reason });
      }
    } catch (cleanupError) {
      console.error("diary_job: enqueue failure could not be saved", { jobId, ...input, error: cleanupError });
    }
    return { ok: false, status: 503, error: detail, jobId };
  }
}

function commitDiary(env: Env, lease: DiaryLease): DiaryCommit {
  return async (entry, refs, stats) => {
    try {
      await env.DB.batch([
        bindDiaryWriteGuard(env.DB, { ...lease, refs, rebuild: entry.rebuild }),
        bindUpsertDailyLog(env.DB, entry),
        bindFinishDiaryJob(env.DB, {
          ...lease, status: "ok", title: stats.title, model: stats.model,
          messageCount: stats.message_count, segmentCount: stats.segments
        }),
        bindRecordDreamFollowup(env.DB, lease.namespace, lease.dateLabel, "diary", { status: "written" }),
        bindClearDiaryJobWakeup(env.DB, lease.id)
      ]);
      return true;
    } catch (error) {
      if (await hasRevokedDiaryInputs(env.DB, lease.namespace, refs)) return "sources_revoked";
      const row = await getDiaryJob(env.DB, lease);
      if (row?.lease_token !== lease.leaseToken || !row.lease_until || Date.parse(row.lease_until) <= Date.now()) {
        return "diary_write_conflict";
      }
      if (!entry.rebuild && await env.DB.prepare("SELECT 1 FROM daily_log WHERE namespace=? AND date=? AND needs_rebuild=1")
        .bind(lease.namespace, lease.dateLabel).first()) return "sources_revoked";
      throw error;
    }
  };
}

async function completeDiaryJob(env: Env, lease: DiaryLease, stats: DiaryWriterStats, stage: string): Promise<void> {
  const { reason } = stats;
  let status: "ok" | "skipped" | "error" = "ok";
  if (!stats.ran) {
    const skipped = !stats.enabled || reason === "no_messages" || reason === "week_already_rolled_up" || reason === "sources_revoked";
    status = skipped ? "skipped" : "error";
    const stored = await finishDiaryJob(env.DB, {
      ...lease, status, reason, model: stats.model, messageCount: stats.message_count, segmentCount: stats.segments
    });
    if (!stored) return;
    await recordDiaryState(env, lease, { status: !stats.enabled ? "off" : skipped ? "skipped" : "failed", reason });
  }
  console.log("diary_job: done", {
    jobId: lease.id, namespace: lease.namespace, dateLabel: lease.dateLabel, stage, status, reason,
    segments: stats.segments, failedSegment: stats.failed_segment
  });
}

export async function rewriteDiarySynchronously(env: Env, input: DiaryDate) {
  const id = await insertQueuedDiaryJob(env.DB, { ...input, trigger: "manual" });
  if (!id) {
    const active = await findActiveDiaryJob(env.DB, input.namespace, input.dateLabel);
    return { ok: false as const, job: active && describeDiaryJob(active) };
  }
  const lease = { ...input, id, leaseToken: newId("dlk") };
  if (!await claimDiaryJobLease(env.DB, { ...lease, stage: "segment" })) {
    const active = await findActiveDiaryJob(env.DB, input.namespace, input.dateLabel);
    return { ok: false as const, job: active && describeDiaryJob(active) };
  }
  try {
    const stats = await runDiaryWriter(env, input.namespace, input.dateLabel, { commit: commitDiary(env, lease) });
    await completeDiaryJob(env, lease, stats, "sync");
    return { ok: true as const, stats };
  } catch (error) {
    await completeDiaryJob(env, lease, { enabled: true, date: input.dateLabel, ran: false, reason: "execution_failed" }, "sync");
    throw error;
  }
}

async function runSegmentStage(env: Env, message: DiaryWriteQueueMessage, lease: DiaryLease, job: DiaryJobRow,
  options: DiaryJobOptions): Promise<void> {
  const { namespace, dateLabel } = lease;
  const context = await prepareDiaryContext(env, namespace, dateLabel);
  if (!context.ready) {
    await completeDiaryJob(env, lease, context.stats, "segment");
    return;
  }
  const { segments, knownMessageIds, existingDraft } = context;
  if (segments.length === 1) {
    const stats = await writeDiaryInOneCall(env, { ...context, ...options, commit: commitDiary(env, lease) });
    await completeDiaryJob(env, lease, stats, "segment");
    return;
  }

  const resume = job.completed_segments > 0 && job.segment_count === segments.length &&
    job.known_message_ids_json === JSON.stringify(knownMessageIds);
  const checkpoint = {
    ...lease, segmentCount: segments.length, knownMessageIds, existingDraft, messageCount: knownMessageIds.length
  };
  const progress = await runDiarySegmentsStep(env, {
    ...context, ...options, startIndex: resume ? job.completed_segments : 0,
    initialNotes: resume ? JSON.parse(job.segment_notes_json ?? "[]") as DiarySegmentNote[] : [],
    minRemainingMs: 2 * DREAM_MODEL_TIMEOUT_MS + (options.retryDelayMs ?? 2_000) + 10_000,
    async onSegmentComplete(current) {
      if (!await saveDiaryJobSegmentProgress(env.DB, { ...checkpoint, ...current })) {
        throw new Error("Diary segment lease was lost");
      }
    }
  });
  if (progress.status === "failed") {
    await completeDiaryJob(env, lease, {
      enabled: true, date: dateLabel, ran: false, reason: progress.reason, model: progress.model,
      message_count: knownMessageIds.length, segments: segments.length, failed_segment: progress.failedSegment
    }, "segment");
    return;
  }

  const stage = progress.status === "paused" ? "segment" : "merge";
  const handedOff = stage === "segment"
    ? await releaseDiaryJobLease(env.DB, lease)
    : await markDiaryJobMerging(env.DB, { ...checkpoint, ...progress });
  if (handedOff) {
    if (!env.MEMORY_QUEUE) throw new Error("Diary continuation requires MEMORY_QUEUE");
    await env.MEMORY_QUEUE.send({ ...message, stage });
  }
}

async function runMergeStage(env: Env, lease: DiaryLease, job: DiaryJobRow, options: DiaryJobOptions): Promise<void> {
  if (!isDiaryWriterEnabled(env)) {
    await completeDiaryJob(env, lease, { enabled: false, date: lease.dateLabel, ran: false, reason: "disabled" }, "merge");
    return;
  }
  const knownMessageIds = JSON.parse(job.known_message_ids_json ?? "[]") as string[];
  const notes = JSON.parse(job.segment_notes_json ?? "[]") as DiarySegmentNote[];
  const existingDraft = JSON.parse(job.existing_draft_json ?? "null") as { title: string; summary: string; updated_at: string } | null;
  const stats = await runDiaryMergeStep(env, {
    namespace: lease.namespace, dateLabel: lease.dateLabel, knownMessageIds, notes, existingDraft,
    speakers: await loadSpeakersForNamespace(env, lease.namespace), segmentCount: job.segment_count ?? notes.length,
    deadlineAt: options.deadlineAt, retryDelayMs: options.retryDelayMs, maxAttempts: options.maxMergeAttempts,
    commit: commitDiary(env, lease)
  });
  await completeDiaryJob(env, lease, stats, "merge");
}

function diaryJobStage(job: DiaryJobRow): DiaryWriteQueueMessage["stage"] {
  return job.phase === "merging" ? "merge" : "segment";
}

function isActiveDiaryJob(job: DiaryJobRow | null): job is DiaryJobRow {
  return job !== null && job.phase !== "done" && (job.status === "queued" || job.status === "running");
}

async function scheduleDiaryLeaseWakeup(env: Env, message: DiaryWriteQueueMessage, job: DiaryJobRow): Promise<void> {
  if (!env.MEMORY_QUEUE) throw new Error("Diary job wakeup requires MEMORY_QUEUE");
  const now = Date.now();
  const until = Date.parse(job.lease_until ?? "");
  const delaySeconds = until > now
    ? Math.min(MAX_QUEUE_DELAY_SECONDS, Math.ceil((until - now) / 1000) + LEASE_WAKEUP_BUFFER_SECONDS)
    : LEASE_WAKEUP_BUFFER_SECONDS;
  const marker = until > now ? `${job.lease_token}:${job.lease_until}` : `expired:${job.phase}:${job.updated_at}`;
  const expiresAt = new Date(now + delaySeconds * 1000).toISOString();
  const reservation = { id: job.id, marker, expiresAt, now: new Date(now).toISOString() };
  if (!await reserveDiaryJobWakeup(env.DB, reservation)) return;
  try {
    await env.MEMORY_QUEUE.send({ ...message, stage: diaryJobStage(job) }, { delaySeconds });
  } catch (error) {
    await clearDiaryJobWakeup(env.DB, job.id, reservation).catch(() => {});
    throw error;
  }
}

export async function recoverExpiredDiaryJobs(env: Env, input: { namespace?: string; limit?: number; now?: number } = {}) {
  const now = input.now ?? Date.now();
  const jobs = await listRecoverableDiaryJobs(env.DB, { ...input, now });
  const enabled = isDiaryWriterEnabled(env);
  let requeued = 0;
  let skippedDisabled = 0;
  for (const job of jobs) {
    const { id, namespace, date_label: dateLabel, trigger } = job;
    const stage = diaryJobStage(job);
    if (!enabled) {
      const lease = { id, namespace, dateLabel, leaseToken: newId("dlk") };
      if (await claimDiaryJobLease(env.DB, { ...lease, stage })) {
        await completeDiaryJob(env, lease, { enabled: false, date: dateLabel, ran: false, reason: "disabled" }, stage);
        skippedDisabled += 1;
      }
      continue;
    }
    if (!env.MEMORY_QUEUE || !await requeueExpiredDiaryJob(env.DB, { id, expectedUpdatedAt: job.updated_at, now })) continue;
    try {
      await env.MEMORY_QUEUE.send({ type: "diary_write", jobId: id, namespace, dateLabel, stage, trigger });
      requeued += 1;
    } catch (error) {
      await restoreRequeuedDiaryJobTimestamp(env.DB, {
        id, requeuedAt: new Date(now).toISOString(), now
      }).catch(() => {});
      console.error("diary_job: recovery enqueue failed", { jobId: id, namespace, dateLabel, error });
    }
  }
  return { scanned: jobs.length, requeued, skippedDisabled };
}

export async function runDiaryJob(env: Env, message: DiaryWriteQueueMessage, options: DiaryJobOptions = {}): Promise<void> {
  const deadlineAt = options.deadlineAt ?? Date.now() + DREAM_BACKGROUND_BUDGET_MS;
  const { jobId: id, namespace, dateLabel, trigger } = message;
  const job = await getDiaryJob(env.DB, { id, namespace });
  if (!job || job.date_label !== dateLabel || job.trigger !== trigger) return;
  if (job.phase === "done") {
    await clearDiaryJobWakeup(env.DB, id).catch(() => {});
    return;
  }
  // If sending the merge message failed, redelivery resumes from the stored phase.
  let stage = diaryJobStage(job);
  const lease = { id, namespace, dateLabel, leaseToken: newId("dlk") };
  if (!await claimDiaryJobLease(env.DB, { ...lease, stage })) {
    const latest = await getDiaryJob(env.DB, lease);
    if (!isActiveDiaryJob(latest)) return;
    stage = diaryJobStage(latest);
    if (Date.parse(latest.lease_until ?? "") > Date.now()) {
      await scheduleDiaryLeaseWakeup(env, message, latest);
      return;
    }
    if (!await claimDiaryJobLease(env.DB, { ...lease, stage })) {
      const rechecked = await getDiaryJob(env.DB, lease);
      if (isActiveDiaryJob(rechecked)) await scheduleDiaryLeaseWakeup(env, message, rechecked);
      return;
    }
  }

  try {
    const current = await getDiaryJob(env.DB, lease);
    if (current?.lease_token !== lease.leaseToken) return;
    if (stage === "merge") await runMergeStage(env, lease, current, { ...options, deadlineAt });
    else await runSegmentStage(env, message, lease, current, { ...options, deadlineAt });
  } catch (error) {
    await releaseDiaryJobLease(env.DB, lease);
    throw error;
  }
}
