import { getMemoryById } from "../db/memories";
import { archiveMemory, getActiveMemoryByFactKey } from "../db/v2/memories";
import { approvedCandidateMemory, getMemoryCandidateById, type MemoryCandidateRow } from "../db/v2/candidates";
import type { CandidateApprovalWrite } from "../db/v2/candidateReview";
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

export async function approveCandidate(
  env: Env,
  namespace: string,
  candidate: MemoryCandidateRow,
  tags: string[] | undefined,
  sourceMessageIds: string[],
  source = "judge",
  write?: CandidateApprovalWrite,
  options: {
    evidence?: MessageRecord[]; deadlineAt?: number; mode?: "review" | "save_new";
    createdAt?: string | null; replaces?: string | null; provenance?: MemoryProvenance;
  } = {}
): Promise<string> {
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
    const result = await writeMemory(env, {
      ...options, namespace, content: candidate.content, factKey: candidate.fact_key,
      replaces,
      type: candidate.type, importance: candidate.importance, confidence: candidate.confidence,
      tags, source, sourceMessageIds, provenance: options.provenance ?? reviewedOrigin(candidate, source),
      validAsOf: candidate.valid_from, validUntil: candidate.valid_until,
      allowWorldFact: isWorldKnowledge(candidate),
      reason: "candidate_approval", mode: options.mode ?? "review", approval: write
    });
    if (result.action === "needs_decision") throw new Error("Candidate still needs a memory write decision.");
    return result.id;
  } catch (error) {
    const done = await committed();
    if (done) return done;
    throw error;
  }
}
