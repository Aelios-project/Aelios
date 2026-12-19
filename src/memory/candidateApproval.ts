import { getMemoryById } from "../db/memories";
import { archiveMemory, getActiveMemoryByFactKey } from "../db/v2/memories";
import { approvedCandidateMemory, getMemoryCandidateById, type MemoryCandidateRow } from "../db/v2/candidates";
import { settlePendingCandidate, type CandidateApprovalWrite } from "../db/v2/candidateReview";
import type { Env, MessageRecord } from "../types";
import { isWorldKnowledge } from "./canonicalTypes";
import { reviewedOrigin, type MemoryProvenance } from "./provenance";
import { writeMemory } from "./writePolicy";

export async function loadCandidateTarget(env: Env, candidate: MemoryCandidateRow) {
  const { namespace, target_memory_id: id, fact_key: factKey, source } = candidate;
  if (source !== "dream_update" && source !== "dream_delete") return null;
  if (id) return getMemoryById(env.DB, { namespace, id });
  if (!factKey || source !== "dream_update") return null;
  const keyed = await getActiveMemoryByFactKey(env.DB, { namespace, factKey });
  return keyed ? getMemoryById(env.DB, { namespace, id: keyed.id }) : null;
}

/** 候选因为撞上手写记忆被作废时，decision_note 里带的原因 (撤回时据此拒绝)。 */
export const COVERED_BY_HANDWRITTEN_REASON = "这件事已经有一条手写记忆，自动整理不改手写记忆，也不另存一份，提议作废";

/** 撤回一条因为已有手写记忆而作废的候选：只放回待审，不写入，批不批由人决定。 */
export function isCoveredByHandWritten(candidate: { status: string; decision_note?: string | null }): boolean {
  return candidate.status === "discarded" && Boolean(candidate.decision_note?.includes(COVERED_BY_HANDWRITTEN_REASON));
}

/**
 * 这次批准是谁定的。必填、没有默认值：新增调用点时编译器逼着选一边，免得默认值在某一侧悄悄出错。
 * - "automatic"：没有人明确点头的自动审核 (夜审 Clef 自动批准、陌生操作自动审核)。撞上手写记忆时
 *   (Clef 判同一件事但有效期不同，或判成要改它) 候选作废、返回 null：自动整理不改手写记忆，也不另存一份。
 * - "explicit"：人在审核页点批准、助手用 MCP memory_review 批准、人点撤回替它执行。照旧生效：
 *   撞上手写记忆时另存一条，和手写那条并存 (手写那条一个字不动)，不会返回 null。
 */
export type CandidateApproval = "automatic" | "explicit";

interface ApproveOptions {
  approval: CandidateApproval;
  evidence?: MessageRecord[]; deadlineAt?: number; mode?: "review" | "save_new";
  createdAt?: string | null; replaces?: string | null; provenance?: MemoryProvenance;
}

/** 批准一条候选，返回写入 (或沿用) 的记忆 id；自动审核撞上手写记忆时候选作废、返回 null。 */
export async function approveCandidate(
  env: Env, namespace: string, candidate: MemoryCandidateRow, tags: string[] | undefined, sourceMessageIds: string[],
  source: string, write: CandidateApprovalWrite | undefined, options: ApproveOptions & { approval: "explicit" }
): Promise<string>;
export async function approveCandidate(
  env: Env, namespace: string, candidate: MemoryCandidateRow, tags: string[] | undefined, sourceMessageIds: string[],
  source: string, write: CandidateApprovalWrite | undefined, options: ApproveOptions
): Promise<string | null>;
export async function approveCandidate(
  env: Env,
  namespace: string,
  candidate: MemoryCandidateRow,
  tags: string[] | undefined,
  sourceMessageIds: string[],
  source: string,
  write: CandidateApprovalWrite | undefined,
  options: ApproveOptions
): Promise<string | null> {
  const committed = async () => {
    const row = await getMemoryCandidateById(env.DB, { namespace, id: candidate.id });
    return row?.status === "approved" || row?.status === "merged" ? row.target_memory_id : null;
  };
  const persisted = await committed();
  if (persisted) return persisted;
  const saved = await approvedCandidateMemory(env.DB, namespace, candidate.id);
  if (saved) {
    if (write) await env.DB.batch([write.guard, write.complete(saved)]);
    return saved;
  }

  try {
    if (candidate.source === "dream_delete" && candidate.target_memory_id) {
      const archived = await archiveMemory(env, { namespace, id: candidate.target_memory_id }, write);
      if (!archived) throw new Error("target memory not found");
      return candidate.target_memory_id;
    }
    const replaces = options.replaces === undefined && candidate.source === "dream_update"
      ? (await loadCandidateTarget(env, candidate))?.id ?? candidate.target_memory_id : options.replaces;
    if (!replaces && candidate.source === "dream_update" && options.replaces !== null) {
      throw new Error("The update target is unavailable.");
    }
    const { approval, ...writeOptions } = options;
    const result = await writeMemory(env, {
      ...writeOptions, dropIfHandWritten: approval === "automatic", namespace, content: candidate.content, factKey: candidate.fact_key,
      replaces,
      type: candidate.type, importance: candidate.importance, confidence: candidate.confidence,
      tags, source, sourceMessageIds, provenance: options.provenance ?? reviewedOrigin(candidate, source),
      validAsOf: candidate.valid_from, validUntil: candidate.valid_until,
      allowWorldFact: isWorldKnowledge(candidate),
      reason: "candidate_approval", mode: options.mode ?? "review", approval: write
    });
    if (result.action === "needs_decision") throw new Error("Candidate still needs a memory write decision.");
    if (result.action === "covered_by_handwritten") {
      // 沿用 judge 前缀 (judge[名字]: / judge: )，好认出是谁审的；人工批准的没有前缀。
      const prefix = write?.note.match(/^judge(?:\[[^\]\n]{1,64}\])?: /)?.[0] ?? "";
      const note = `${prefix}${COVERED_BY_HANDWRITTEN_REASON}`;
      if (write) await env.DB.batch([write.guard, write.discard(note, result.id)]);
      else await settlePendingCandidate(env.DB, candidate, { status: "discarded", note, memoryId: result.id }).run();
      return null;
    }
    return result.id;
  } catch (error) {
    const done = await committed();
    if (done) return done;
    throw error;
  }
}
