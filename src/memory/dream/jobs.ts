import { claimQueuedDreamRun, failActiveDreamRun } from "../../db/dreamRuns";
import type { DreamRunQueueMessage, Env } from "../../types";
import { runDailyMemoryDigest, type DailyDigestRunResult } from "../dailyDigest";
import { nowIso } from "../../utils/time";
import { writeDiaryAfterDream } from "../diaryWriter";
import { diaryAction, runDreamFollowups } from "./followups";
import { DREAM_BACKGROUND_BUDGET_MS } from "./nightly";

/**
 * At-most-one pipeline invocation per persisted job, not exactly-once completion.
 * After a claim, crashes/unknown outcomes require inspection, never automatic replay.
 * A DB claim failure can be retried safely by the existing queue handler.
 */
export async function runDreamJob(
  env: Env,
  job: DreamRunQueueMessage,
  runDigest: typeof runDailyMemoryDigest = runDailyMemoryDigest,
  runDiary: typeof writeDiaryAfterDream = writeDiaryAfterDream
): Promise<void> {
  if (!(await claimQueuedDreamRun(env.DB, job))) return;
  try {
    const deadlineAt = Date.now() + DREAM_BACKGROUND_BUDGET_MS;
    const options = { dateLabel: job.dateLabel, force: job.force, trigger: "manual" as const, runId: job.runId };
    if (job.dryRun) {
      let persisted = false;
      const savePreview = async (result: DailyDigestRunResult) => {
        const { proposal, routing_plan } = result;
        const extracted_memories = result.ran ? result.extracted_memories : undefined;
        const { proposal: _proposal, routing_plan: _plan, ...details } = result;
        const payload = {
          run_id: job.runId, date: job.dateLabel, dry_run: true,
          result: result.ran ? { ran: true, stats: result.stats } : details,
          proposal, routing_plan, extracted_memories
        };
        await env.DB.prepare(`INSERT INTO memory_events (id, namespace, event_type, payload_json, created_at)
          VALUES (?, ?, 'dream_preview', ?, ?)`).bind(`evt_dream_preview:${job.runId}`, job.namespace, JSON.stringify(payload), nowIso()).run();
        persisted = true;
      };
      const result = await runDigest(env, job.namespace, {
        ...options, deadlineAt, dryRun: true, onDryRunResult: ({ result }) => savePreview(result)
      });
      if (!persisted) await savePreview(result);
      return;
    }
    const result = await runDigest(env, job.namespace, options);
    await runDreamFollowups(env, job.namespace, job.dateLabel, diaryAction(result), {
      deadlineAt, deferDiaryToQueue: Boolean(env.MEMORY_QUEUE), diaryTrigger: "manual",
      runDiary: runDiary === writeDiaryAfterDream ? undefined : runDiary
    });
  } catch (error) {
    console.error("dream_job: execution failed", { runId: job.runId, namespace: job.namespace, dateLabel: job.dateLabel, error });
    // The orchestrator also finalizes failures; this fallback only touches an unresolved claim.
    // Do not leak model/provider payloads into persisted job errors.
    await failActiveDreamRun(env.DB, {
      id: job.runId,
      expectedStatus: "running",
      reason: "execution_failed",
      error: "Dream execution failed; inspect status before starting another task."
    });
    // Acknowledged after recording failure: retrying side-effecting work is unsafe.
  }
}
