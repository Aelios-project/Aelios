import { fetchMemoriesWithLifecycleByIds } from "../db/memories";
import { candidateApprovalWrite } from "../db/v2/candidateReview";
import { getMemoryCandidateById, type MemoryCandidateRow } from "../db/v2/candidates";
import { supersedeMemory } from "../db/v2/memories";
import type { Env } from "../types";
import { nowIso } from "../utils/time";
import { parseJsonArray } from "./candidateJudge";
import { isWorldKnowledge } from "./canonicalTypes";
import { isScopedDecisionRecord } from "./currentState/store";
import { isHandWrittenMemory } from "./rewriteGuard";
import { DREAM_MONTHLY_REVIEW_SOURCE, MONTHLY_MERGE_REASON, parseOrigin, reviewedOrigin } from "./provenance";
import { MEMORY_REWRITE_LIMIT } from "./writePolicy";

/**
 * 月度回顾不碰手写记忆：批准会用 source "review" 替换保留的那条、归档其余几条，手写身份就丢了。
 * 新提议本来就不选手写记忆 (runMonthlyMemoryReview)；这里挡的是改版前挂着的旧提议，和提议生成后才变成手写的条目。
 */
export class MonthlyReviewHandWrittenError extends Error {
  constructor() {
    super("This monthly suggestion involves a hand-written memory. Edit it on the memory page instead.");
    this.name = "MonthlyReviewHandWrittenError";
  }
}

export async function approveMonthlyMemoryReview(env: Env, candidate: MemoryCandidateRow): Promise<string> {
  const { DB: db } = env;
  const { namespace, id } = candidate;
  const proposal = parseOrigin(candidate.provenance)?.monthly_review;
  if (candidate.source !== DREAM_MONTHLY_REVIEW_SOURCE || !proposal?.entries.length || proposal.entries.length > 4 ||
    !candidate.content.trim() || [...candidate.content].length > MEMORY_REWRITE_LIMIT) {
    throw new Error("Invalid monthly memory proposal.");
  }
  if (candidate.status === "approved" && candidate.target_memory_id) return candidate.target_memory_id;
  const [first, ...duplicates] = proposal.entries;
  if (candidate.status !== "pending" || first.id !== candidate.target_memory_id) throw new Error("Monthly proposal was already decided.");
  const rows = await fetchMemoriesWithLifecycleByIds(db, { namespace, ids: proposal.entries.map(entry => entry.id) });
  const byId = new Map(rows.map(row => [row.record.id, row.record]));
  const keeper = byId.get(first.id);
  if (!keeper || rows.length !== proposal.entries.length || rows.some(row => isScopedDecisionRecord(row.record))) {
    throw new Error("A memory in the monthly proposal has changed.");
  }
  if (rows.some(row => isHandWrittenMemory(row.record))) throw new MonthlyReviewHandWrittenError();
  const now = nowIso();
  const write = candidateApprovalWrite(db, candidate, { source: candidate.source, note: "monthly_review_approved", target: null });
  const check = proposal.entries.map(entry => db.prepare(`SELECT CASE WHEN EXISTS (
    SELECT 1 FROM memories m LEFT JOIN memory_lifecycle lc ON lc.memory_id=m.id
    WHERE m.namespace=? AND m.id=? AND m.status='active' AND m.pinned=0
      AND COALESCE(m.version_status,'current')='current' AND m.content=? AND m.updated_at=? AND m.type=? AND m.tags IS ?
      AND lc.valid_as_of IS ? AND lc.valid_until IS ? AND (lc.valid_until IS NULL OR julianday(lc.valid_until)>julianday('now'))
    ) THEN 1 ELSE json('monthly reviewed memory changed') END`)
    .bind(namespace, entry.id, entry.content, entry.revision, entry.type, entry.tags, entry.valid_as_of, entry.valid_until));
  write.effects = duplicates.flatMap(entry => [
    db.prepare("UPDATE memories SET status='archived', updated_at=? WHERE namespace=? AND id=?")
      .bind(now, namespace, entry.id),
    db.prepare(`INSERT INTO memory_lifecycle (memory_id, namespace, review_reason, seen_count)
      VALUES (?, ?, ?, 0) ON CONFLICT(memory_id) DO UPDATE SET review_reason=excluded.review_reason`)
      .bind(entry.id, namespace, MONTHLY_MERGE_REASON)
  ]);
  const tags = duplicates.length ? [...new Set(proposal.entries.flatMap(entry => parseJsonArray(entry.tags)))] : undefined;
  const provenance = reviewedOrigin(candidate, "monthly_review");
  delete provenance.monthly_review;
  try {
    const result = await supersedeMemory(env, {
      namespace, oldId: keeper.id, newContent: candidate.content, newType: keeper.type,
      allowWorldFact: isWorldKnowledge(keeper), tags,
      validAsOf: first.valid_as_of, validUntil: first.valid_until, closePreviousValidity: false,
      reason: duplicates.length ? MONTHLY_MERGE_REASON : "monthly_memory_shorten",
      confidence: Math.max(...rows.map(row => row.record.confidence)),
      importance: Math.max(...rows.map(row => row.record.importance)),
      source: "review", provenance,
      sourceMessageIds: [...new Set(rows.flatMap(row => parseJsonArray(row.record.source_message_ids)))]
    }, { ...write, checks: check });
    const vectors = duplicates.flatMap(entry => byId.get(entry.id)?.vector_id ?? []);
    if (env.VECTORIZE && vectors.length) {
      await env.VECTORIZE.deleteByIds(vectors).catch(() => console.warn("monthly memory review: archived vectors remain"));
    }
    return result.newId;
  } catch (error) {
    const updated = await getMemoryCandidateById(db, { namespace, id });
    if (updated?.status === "approved" && updated.target_memory_id) return updated.target_memory_id;
    throw error;
  }
}
