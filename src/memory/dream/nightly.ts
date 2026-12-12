import { listActiveDiaryJobDates } from "../../db/diaryJobs";
import { readDreamFollowup } from "../../db/dreamFollowup";
import { readCursor, writeCursor } from "../../db/retention";
import { getDailyLog, getFoldedWeek, getWeeklyLog } from "../../db/v2";
import type { Env, NightlyNamespaceQueueMessage } from "../../types";
import { recoverExpiredDiaryJobs } from "../diaryJobs";
import { isDiaryWriterEnabled, runDiaryWriter } from "../diaryWriter";
import { getDateLabelsLookback } from "../dreamDates";
import { isDreamEnabled, readDreamTimeZone } from "../dreamEnv";
import { backfillFts } from "../fts";
import { runMemoryRetention } from "../retention";
import { runVectorBackfill } from "../vectorBackfill";
import { getIsoWeekLabelForDateLabel } from "../weeklyRollup";
import { diaryAction, type DreamDiaryOptions, queueDreamDiary, runDreamDiary, runDreamFollowups } from "./followups";
import { countRawMessagesForDateLabel } from "./helpers";
import { runMonthlyMemoryReview } from "./monthlyReview";
import { runDailyMemoryDigest, runDreamBackfill } from "./orchestrator";
import { runMonthlyRollupTrigger, runWeeklyRollupTrigger } from "./rollupPhase";

// Keep a minute for Worker shutdown and bookkeeping before the 15-minute wall limit.
export const DREAM_BACKGROUND_BUDGET_MS = 14 * 60_000;
const FOLLOWUP_RESERVE_MS = 4 * 60_000;
const MONTHLY_REVIEW_RESERVE_MS = 5 * 60_000;
const MAINTENANCE_RESERVE_MS = 2 * 60_000;
const DREAM_CATCHUP_RESERVE_MS = 2 * 60_000;
const QUEUE_REVIEW_RESERVE_MS = 60_000;
const DIARY_LOOKBACK_DAYS = 7;
const START_WORK_MARGIN_MS = 30_000;

function nightlyBatchLimit(env: Env): number {
  const limit = Number(env.DREAM_MAX_RUNS || env.DAILY_DIGEST_MAX_RUNS || 10);
  return Number.isFinite(limit) ? Math.min(Math.max(Math.floor(limit), 1), 10) : 10;
}

export async function runNightlyDream(env: Env, namespace: string, dateLabel: string, deadlineAt: number,
  options: DreamDiaryOptions = {}): Promise<unknown[]> {
  const results: unknown[] = [];
  const month = dateLabel.slice(0, 7);
  const monthlyDue = options.deferDiaryToQueue && isDreamEnabled(env) &&
    (await readCursor(env.DB, `monthly_memory_review:${namespace}`) ?? "") < month;
  const followupDeadline = deadlineAt - (monthlyDue ? MONTHLY_REVIEW_RESERVE_MS : 0);
  const extractUntil = followupDeadline - (options.deferDiaryToQueue ? QUEUE_REVIEW_RESERVE_MS : FOLLOWUP_RESERVE_MS);
  let diary: ReturnType<typeof diaryAction> = "skip";

  try {
    const batchLimit = nightlyBatchLimit(env);
    for (let batch = 0; batch < batchLimit && Date.now() + START_WORK_MARGIN_MS < extractUntil; batch += 1) {
      const result = await runDailyMemoryDigest(env, namespace, { dateLabel, trigger: "cron", deadlineAt: extractUntil });
      results.push({ type: "primary", result });
      diary = diaryAction(result);
      if (!result.ran || !result.stats.hasMore) break;
    }
  } catch (error) {
    console.error("nightly dream: extraction stopped", { namespace, dateLabel, error });
  }

  const { candidate_judge, diary_writer } = await runDreamFollowups(env, namespace, dateLabel, diary, {
    ...options, deadlineAt: followupDeadline
  });
  results.push({ type: "candidate_judge", result: candidate_judge });
  if (diary_writer) results.push({ type: "diary_writer", result: diary_writer });
  try {
    const monthly = await runMonthlyMemoryReview(env, namespace, month, deadlineAt);
    if (monthly.ran) results.push({ type: "monthly_memory_review", result: monthly });
  } catch (error) {
    console.error("nightly dream: monthly memory review failed", { namespace, dateLabel, remainingMs: deadlineAt - Date.now(), error });
  }
  return results;
}

export async function runNightlyCatchup(env: Env, namespace: string, dateLabel: string, deadlineAt: number,
  options: DreamDiaryOptions = {}): Promise<unknown[]> {
  const results: unknown[] = [];
  const hasTime = () => Date.now() + START_WORK_MARGIN_MS < deadlineAt;
  if (!hasTime()) return results;

  if (isDreamEnabled(env)) {
    const backfill = await runDreamBackfill(env, namespace, {
      anchorDateLabel: dateLabel, deadlineAt, lookback: options.deferDiaryToQueue ? DIARY_LOOKBACK_DAYS - 1 : undefined
    });
    for (const item of backfill) {
      results.push({ type: "backfill", date_label: item.dateLabel, result: item.result });
      if ((options.deferDiaryToQueue || hasTime()) && diaryAction(item.result) === "write") {
        const result = options.deferDiaryToQueue
          ? await queueDreamDiary(env, namespace, item.dateLabel, "backfill")
          : await runDreamDiary(env, namespace, item.dateLabel, deadlineAt);
        results.push({ type: "backfill_diary", date_label: item.dateLabel, result });
      }
    }
  }

  if (options.deferDiaryToQueue || !hasTime()) return results;
  const rebuildCursor = `diary_rebuild:${namespace}`;
  const afterDate = await readCursor(env.DB, rebuildCursor);
  const rebuild = await env.DB.prepare(`SELECT date FROM daily_log WHERE namespace=? AND needs_rebuild=1
    ORDER BY (date <= ?) ASC, date LIMIT 3`).bind(namespace, afterDate ?? "").all<{ date: string }>();
  for (const { date } of rebuild.results) {
    if (!hasTime()) break;
    const result = await runDreamDiary(env, namespace, date, deadlineAt);
    results.push({ type: "backfill_diary", date_label: date, result });
    await writeCursor(env.DB, rebuildCursor, date);
  }
  return results;
}

export async function findMissingDiaryDates(env: Env, namespace: string, anchorDateLabel: string,
  lookbackDays = DIARY_LOOKBACK_DAYS): Promise<string[]> {
  const timeZone = readDreamTimeZone(env);
  const labels = getDateLabelsLookback(anchorDateLabel, lookbackDays, timeZone);
  const activeDates = new Set(await listActiveDiaryJobDates(env.DB, namespace));
  const missing: string[] = [];
  for (const date of labels) {
    if (activeDates.has(date) || !await countRawMessagesForDateLabel(env.DB, { namespace, dateLabel: date, timeZone })) continue;
    const [entry, followup] = await Promise.all([
      getDailyLog(env.DB, { namespace, date }), readDreamFollowup(env.DB, namespace, date)
    ]);
    // Entries from before follow-up tracking still count as diaries. A review-only report can
    // be left over from a Worker that stopped while replacing the draft with the diary.
    if (entry && (!followup || ["written", "skipped", "off"].includes(followup.diary?.status ?? ""))) continue;
    const week = getIsoWeekLabelForDateLabel(date, timeZone);
    const rolledUp = await getWeeklyLog(env.DB, { namespace, week }) ?? await getFoldedWeek(env.DB, { namespace, week });
    if (rolledUp && !await env.DB.prepare("SELECT 1 FROM daily_log WHERE namespace=? AND date=? AND needs_rebuild=1")
      .bind(namespace, date).first()) continue;
    missing.push(date);
  }
  const oldestLabel = labels[labels.length - 1] ?? anchorDateLabel;
  const afterDate = await readCursor(env.DB, `diary_rebuild:${namespace}`);
  const older = await env.DB.prepare(`SELECT date FROM daily_log WHERE namespace=? AND needs_rebuild=1 AND date < ?
    ORDER BY (date <= ?) ASC, date LIMIT 3`).bind(namespace, oldestLabel, afterDate ?? "").all<{ date: string }>();
  return [...missing, ...older.results.map(row => row.date)];
}

export async function runNightlyNamespace(env: Env, message: NightlyNamespaceQueueMessage,
  options: { budgetMs?: number } = {}): Promise<void> {
  const { namespace, dateLabel, cron } = message;
  const startedAt = Date.now();
  const deadlineAt = startedAt + (options.budgetMs ?? DREAM_BACKGROUND_BUDGET_MS);
  const catchupUntil = deadlineAt - MAINTENANCE_RESERVE_MS;
  const dreamUntil = catchupUntil - DREAM_CATCHUP_RESERVE_MS;
  const deferDiaryToQueue = Boolean(env.MEMORY_QUEUE);
  const results: Record<string, unknown> = {};
  const queuedDiaries: string[] = [];
  console.log("nightly_namespace: start", { namespace, dateLabel, cron });

  async function perform(name: string, action: () => Promise<unknown>) {
    try {
      results[name] = await action();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      results[name] = { ok: false, error: detail };
      console.error("nightly_namespace: stage failed", { namespace, dateLabel, stage: name, error });
    }
  }

  await perform("diary_recovery", () => recoverExpiredDiaryJobs(env, { namespace, limit: 50 }));
  await perform("dream", () => runNightlyDream(env, namespace, dateLabel, dreamUntil, { deferDiaryToQueue }));
  await perform("dream_catchup", () => runNightlyCatchup(env, namespace, dateLabel, catchupUntil, { deferDiaryToQueue }));
  if (isDiaryWriterEnabled(env)) {
    await perform("diary_backfill", async () => {
      const missing = await findMissingDiaryDates(env, namespace, dateLabel);
      const oldest = getDateLabelsLookback(dateLabel, DIARY_LOOKBACK_DAYS, readDreamTimeZone(env)).at(-1) ?? dateLabel;
      for (const date of missing) {
        if (!deferDiaryToQueue && Date.now() + START_WORK_MARGIN_MS >= catchupUntil) break;
        await perform(`diary:${date}`, async () => {
          const result = deferDiaryToQueue
            ? await queueDreamDiary(env, namespace, date, "backfill")
            : await runDiaryWriter(env, namespace, date, { deadlineAt: catchupUntil });
          if (result.reason === "queued" || result.reason === "already_queued") queuedDiaries.push(date);
          if (date < oldest && result.reason !== "enqueue_failed") await writeCursor(env.DB, `diary_rebuild:${namespace}`, date);
          return result;
        });
      }
      return { dates: missing };
    });
  }
  await perform("retention", () => runMemoryRetention(env, namespace, { nightly: true }));
  await perform("fts_backfill", () => backfillFts(env.DB, { namespace, limit: 400 }));
  await perform("vector_backfill", async () => {
    const report = await runVectorBackfill(env, { namespace, dryRun: false, limit: 50 });
    return { active_memories: report.active_memories, counts: report.counts, unchecked: report.unchecked,
      repair: report.repair && { ...report.repair, failed: report.repair.failed.slice(0, 10) }, errors: report.errors };
  });
  await perform("weekly_rollup", () => runWeeklyRollupTrigger(env, namespace));
  await perform("monthly_rollup", () => runMonthlyRollupTrigger(env, namespace));
  console.log("nightly_namespace: done", { namespace, dateLabel, cron, elapsedMs: Date.now() - startedAt, queuedDiaries, results });
}
