import { getMemoryById } from "../db/memories";
import type { MemoryCandidateRow } from "../db/v2/candidates";
import { candidateApprovalWrite, settlePendingCandidate } from "../db/v2/candidateReview";
import type { Env, MemoryRecord, MessageRecord } from "../types";
import { approveCandidate } from "./candidateApproval";
import { isWorldKnowledge } from "./canonicalTypes";
import { classifyDreamOperation, CLEF_REVIEW_TIMEOUT_MS } from "./clefJudge";
import { isScopedDecisionRecord } from "./currentState/store";
import { DreamModelTimeoutError, withDreamModelDeadline } from "./dream/modelCall";
import { parseOrigin } from "./provenance";
import { isHandWrittenMemory, REWRITE_BLOCK_REASONS } from "./rewriteGuard";
import type { DreamSpeakers } from "./speakers";

const ACTION_SOURCES = { add: "dream_add", update: "dream_update", archive: "dream_delete" };

function isWritableTarget(memory: MemoryRecord, revision: string): boolean {
  return memory.status === "active" && memory.version_status !== "superseded" && !memory.pinned &&
    memory.updated_at === revision && !isHandWrittenMemory(memory) &&
    !isScopedDecisionRecord(memory);
}

/**
 * A person, or the assistant reviewing for them, can keep an unclassified proposal as a new memory.
 * Nothing existing is updated or archived, so this needs no Clef decision and works with auto-review off.
 */
export async function keepOperationAsNewMemory(
  env: Env,
  candidate: MemoryCandidateRow,
  input: { tags?: string[]; sourceIds: string[]; reviewer: string; note: string }
): Promise<string> {
  const source = ACTION_SOURCES.add;
  const write = candidateApprovalWrite(env.DB, candidate, { source, target: null, note: input.note });
  const memoryId = await approveCandidate(env, candidate.namespace, {
    ...candidate, source, fact_key: null, target_memory_id: null
  }, input.tags, input.sourceIds, input.reviewer, write, { mode: "save_new" });
  // save_new 不走判重审查，不会撞上手写记忆被作废。
  if (!memoryId) throw new Error("Keeping the proposal as a new memory wrote nothing.");
  return memoryId;
}

export async function reviewDreamOperation(
  env: Env,
  candidate: MemoryCandidateRow,
  input: { messages: MessageRecord[]; sourceIds: string[]; tags?: string[]; speakers: DreamSpeakers | null; judgePrefix: string }
): Promise<"approved" | "discarded" | "kept" | "failed"> {
  const { DB: db } = env;
  const { namespace, id } = candidate;
  const { messages, sourceIds, tags, speakers, judgePrefix } = input;
  const hold = async (note: string, outcome: "kept" | "failed" = "kept") => {
    if (candidate.decision_note !== note) await settlePendingCandidate(db, candidate, { status: "pending", note }).run();
    return outcome;
  };
  if (!messages.length || messages.length !== sourceIds.length) return hold("operation_evidence_missing");
  const proposal = parseOrigin(candidate.provenance)?.proposed_operation;
  if (!proposal) return hold("operation_uncertain");

  const old = proposal.target ? await getMemoryById(db, { namespace, id: proposal.target.id }) : null;
  const writable = Boolean(old && proposal.target && isWritableTarget(old, proposal.target.revision));
  let action: Awaited<ReturnType<typeof classifyDreamOperation>>;
  try {
    action = await withDreamModelDeadline((signal) =>
      classifyDreamOperation(env, candidate, messages, speakers, proposal, old ? { content: old.content, writable } : null, signal),
      CLEF_REVIEW_TIMEOUT_MS
    );
  } catch (error) {
    console.warn("candidate judge: operation classification failed", { namespace, id, error });
    return hold(error instanceof DreamModelTimeoutError ? "operation_clef_timeout" : "operation_clef_failed", "failed");
  }
  if (action === null) return hold("operation_clef_failed", "failed");
  if (action === "uncertain") return hold("operation_uncertain");
  if (action === "no_op") {
    const result = await settlePendingCandidate(db, candidate, {
      status: "discarded", note: `${judgePrefix}No memory change supported.`
    }).run();
    return result.meta.changes ? "discarded" : "kept";
  }

  const target = action === "add" ? null : old;
  if (action !== "add" && (!target || !writable)) return hold("operation_target_unavailable");
  // 世界知识只许自动归档、不许自动改写 (它的内容只由自己的通道更新)：判成改写就丢掉这条提议，不留待审、不再审。
  if (action === "update" && target && isWorldKnowledge(target)) {
    const result = await settlePendingCandidate(db, candidate, {
      status: "discarded", note: `${judgePrefix}${REWRITE_BLOCK_REASONS.target_world_fact}，提议作废`
    }).run();
    return result.meta.changes ? "discarded" : "kept";
  }
  if (action === "update" && target?.content.trim() === candidate.content.trim()) return hold("operation_uncertain");
  const source = ACTION_SOURCES[action];
  const write = candidateApprovalWrite(db, candidate, {
    source, target, note: `${judgePrefix}Classified unfamiliar Dream operation as ${action} based on the cited messages.`
  });
  try {
    const memoryId = await approveCandidate(env, namespace, {
      ...candidate, source, fact_key: null, target_memory_id: target?.id ?? null
    }, tags, sourceIds, "judge", write, { evidence: messages });
    // 判成新增、撞上一条手写记忆：候选已作废 (approveCandidate)。
    return memoryId ? "approved" : "discarded";
  } catch (error) {
    console.warn("candidate judge: classified operation write failed", { namespace, id, error });
    return hold("operation_write_failed", "failed");
  }
}
