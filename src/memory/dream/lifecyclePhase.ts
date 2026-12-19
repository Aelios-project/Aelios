import {
  createMemoryCandidate,
  resolveMemoryFactKey,
  upsertDailyLog
} from "../../db/v2";
import { getMemoryById } from "../../db/memories";
import { dreamOrigin } from "../provenance";
import { autoRewriteBlock } from "../rewriteGuard";
import { isWorldKnowledge, WORLD_FACT_TYPE } from "../canonicalTypes";
import type { Env, MessageRecord } from "../../types";
import { readString } from "../../utils/parse";
import type { ExtractedMemory } from "../extract";
import { getVectorMemory } from "../vectorStore";
import type { DailyDigestResult } from "./helpers";
import {
  queueDreamExtractedMemories,
  recordDreamReviewProposal,
  sanitizeDreamDigestLists
} from "./judgePhase";

/** supersede / archive / upsert / candidate queue + daily log write */
export async function applyDreamV2(
  env: Env,
  input: {
    namespace: string;
    strategy: "upsert" | "review";
    dateLabel: string;
    messages: MessageRecord[];
    digest: DailyDigestResult;
    messageIds: string[];
    contextMemoryIds?: string[];
    extracted: ExtractedMemory[];
    guard?: D1PreparedStatement;
    writeDailyDraft?: boolean;
  }
): Promise<{
  added: number;
  updated: number;
  deleted: number;
  queuedCandidates: number;
  longtail: number;
  errors: Array<{ target_id: string; reason: string }>;
}> {
  const { namespace, strategy, dateLabel, digest, messageIds, extracted } = input;
  const origin = (refs?: string[], target?: string) => dreamOrigin(evidence(refs), { messages: messageIds, memories: input.contextMemoryIds, target });
  const evidence = (refs?: string[]) => [...new Set(refs)].filter(id => messageIds.includes(id));
  const isReview = strategy === "review";
  const updated = 0;
  const deleted = 0;
  let queuedCandidates = 0;
  const errors: Array<{ target_id: string; reason: string }> = [];

  if (isReview) {
    queuedCandidates += await queueDreamExtractedMemories(env, {
      namespace,
      memories: extracted, digestDecisions: digest.decisions, contextIds: input.contextMemoryIds,
      messageIds, messages: input.messages, guard: input.guard
    });
    await recordDreamReviewProposal(env, { namespace, dateLabel, digest, messageIds });
    return { added: 0, updated: 0, deleted: 0, queuedCandidates, longtail: 0, errors: [] };
  }

  queuedCandidates += await queueDreamExtractedMemories(env, {
    namespace,
    memories: extracted, digestDecisions: digest.decisions, contextIds: input.contextMemoryIds,
    messageIds, messages: input.messages, guard: input.guard
  });

  for (const item of digest.memories_to_add ?? []) {
    const content = readString(item.content);
    if (!content) continue;
    try {
      await createMemoryCandidate(env.DB, {
        namespace,
        type: item.type ?? "note",
        content,
        factKey: item.fact_key ?? null,
        confidence: item.confidence ?? 0.72,
        importance: item.importance ?? 0.72,
        tags: item.tags,
        validFrom: item.valid_from,
        validUntil: item.valid_until,
        sourceMessageIds: evidence(item.source_message_ids),
        provenance: origin(item.source_message_ids),
        source: "dream_add"
      }, input.guard);
      queuedCandidates += 1;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn("dream: add failed", { namespace, reason });
      errors.push({ target_id: content.slice(0, 40), reason });
    }
  }

  const { updates: memoriesToUpdate, deletes: memoriesToDelete } = sanitizeDreamDigestLists(
    digest.memories_to_update ?? [],
    digest.memories_to_delete ?? []
  );

  for (const item of memoriesToUpdate) {
    try {
      if (!item.content) continue;
      const target = await getMemoryById(env.DB, { namespace, id: item.target_id });
      const blocked = autoRewriteBlock(target, "update");
      if (blocked === "target_missing" || blocked === "target_inactive") {
        console.warn("dream: update target missing", { namespace, target_id: item.target_id });
        errors.push({ target_id: item.target_id, reason: "target_not_found" });
        continue;
      }
      // 置顶、手写、决定记录、世界知识不许自动改写：提了也批不了，不进审核队列。
      if (!target || blocked) continue;
      const inheritedFactKey = await resolveMemoryFactKey(env, item.target_id, namespace);
      await createMemoryCandidate(env.DB, {
        namespace,
        type: isWorldKnowledge(target) ? WORLD_FACT_TYPE : item.type ?? target.type,
        allowWorldFact: isWorldKnowledge(target),
        content: item.content,
        factKey: inheritedFactKey,
        confidence: item.confidence ?? 0.72,
        importance: item.importance ?? 0.72,
        tags: item.tags,
        validFrom: item.valid_from,
        validUntil: item.valid_until,
        sourceMessageIds: evidence(item.source_message_ids),
        provenance: origin(item.source_message_ids, item.target_id),
        source: "dream_update",
        targetMemoryId: item.target_id
      }, input.guard);
      queuedCandidates += 1;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn("dream: update failed", { namespace, target_id: item.target_id, reason });
      errors.push({ target_id: item.target_id, reason });
    }
  }

  for (const item of memoriesToDelete) {
    try {
      const existing = await getVectorMemory(env, item.target_id, { requireD1Backing: true });
      if (!existing || existing.namespace !== namespace) continue;
      // 向量侧的记录不带 fact_key，认不出决定记录；按 D1 整行判断能不能自动归档。
      if (autoRewriteBlock(await getMemoryById(env.DB, { namespace, id: existing.id }), "archive")) continue;

      await createMemoryCandidate(env.DB, {
        namespace,
        type: existing.type,
        allowWorldFact: isWorldKnowledge(existing),
        content: existing.content,
        factKey: null,
        confidence: 0.72,
        importance: existing.importance,
        tags: [],
        sourceMessageIds: evidence(item.source_message_ids),
        provenance: origin(item.source_message_ids, item.target_id),
        source: "dream_delete",
        targetMemoryId: item.target_id,
        decisionNote: item.reason ?? "dream_delete"
      }, input.guard);
      queuedCandidates += 1;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn("dream: delete failed", { namespace, target_id: item.target_id, reason });
      errors.push({ target_id: item.target_id, reason });
    }
  }

  if (input.writeDailyDraft !== false) {
    await upsertDailyLog(env.DB, {
      namespace,
      date: dateLabel,
      title: digest.title ?? dateLabel,
      summary: digest.summary ?? "",
      sourceMessageIds: evidence(digest.source_message_ids),
      contextRefs: origin(digest.source_message_ids).context_refs,
      housekeepingDraft: true
    });
  }

  return { added: 0, updated, deleted, queuedCandidates, longtail: 0, errors };
}

export async function runLifecyclePhase(
  env: Env,
  input: {
    namespace: string;
    strategy: "upsert" | "review";
    dateLabel: string;
    messages: MessageRecord[];
    digest: DailyDigestResult;
    messageIds: string[];
    contextMemoryIds?: string[];
    extracted: ExtractedMemory[];
    guard?: D1PreparedStatement;
    writeDailyDraft?: boolean;
  }
): Promise<Awaited<ReturnType<typeof applyDreamV2>>> {
  return applyDreamV2(env, input);
}
