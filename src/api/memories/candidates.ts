import { toMemoryApiRecord } from "../../memory/search";
import { isScopedDecisionRecord } from "../../memory/currentState/store";
import { readNumber } from "../../utils/request";
import { authenticate } from "../../auth/apiKey";
import { requireScope } from "../../auth/scopes";
import { fetchMemoriesByIds, getMemoryById } from "../../db/memories";
import { getMessagesByIds, retainedMessageIds } from "../../db/messages";
import { candidateApprovalWrite, settlePendingCandidate } from "../../db/v2/candidateReview";
import { approveCandidate, loadCandidateTarget } from "../../memory/candidateApproval";
import { keepOperationAsNewMemory } from "../../memory/operationReview";
import { DREAM_MONTHLY_REVIEW_SOURCE, parseOrigin, reviewedOrigin, UNCLASSIFIED_DREAM_SOURCE } from "../../memory/provenance";
import { approveMonthlyMemoryReview, MonthlyReviewHandWrittenError } from "../../memory/monthlyReviewApproval";
import { reviewDailyDecisionByHand } from "../../memory/dream/dailyDecisionReview";
import { clampMemoryType } from "../../memory/canonicalTypes";
import {
  fetchMemoryLifecycleRows,
  getImportCandidateDay,
  getMemoryCandidateById,
  IMPORT_CANDIDATE_SOURCES,
  isImportCandidateSource,
  listJudgeDecisionsSince,
  listMemoryCandidates
} from "../../db/v2";
import { undoJudgeDecision } from "../../memory/candidateJudge";
import { isClefReviewOn } from "../../memory/clefJudge";
import type { Env } from "../../types";
import { json, openAiError } from "../../utils/json";
import {
  readJsonObject,
  readPositiveInt,
  readString,
  readStringArray,
  resolveNamespace
} from "../../utils/request";
import {
  parseJsonArray,
  toCandidateApiRecord,
  toJudgeDecisionRecord
} from "./shared";

export async function handleMemoryCandidates(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  if (!auth.ok) return openAiError("Unauthorized", 401, "authentication_error");

  const url = new URL(request.url);
  const namespace = resolveNamespace(auth.profile, url.searchParams.get("namespace"));
  const parts = url.pathname.split("/").filter(Boolean);
  const id = parts[2];
  const action = parts[3];

  if (request.method === "GET" && !id) {
    const scopeError = requireScope(auth.profile, "memory:read");
    if (scopeError) return scopeError;
    // scope=daily 只要日常整理出来的，scope=import 只要导入的；不带就全要 (老客户端照旧)。
    const scope = readString(url.searchParams.get("scope"));
    const rows = await listMemoryCandidates(env.DB, {
      namespace,
      status: readString(url.searchParams.get("status")) || "pending",
      limit: readPositiveInt(url.searchParams.get("limit"), 100, 200),
      ...(scope === "daily" ? { excludeSources: IMPORT_CANDIDATE_SOURCES } : {}),
      ...(scope === "import" ? { onlySources: IMPORT_CANDIDATE_SOURCES } : {})
    });
    const targetIds = rows.flatMap(row => row.source === "dream_update" && row.target_memory_id ? [row.target_memory_id] : []);
    const targets = await fetchMemoriesByIds(env.DB, { namespace, ids: targetIds });
    const existing = new Map(targets.map(row => [row.id, row.content]));
    return json({ data: rows.map(row => ({ ...toCandidateApiRecord(row),
      ...(row.source === "dream_update" && row.target_memory_id ? { existing_content: existing.get(row.target_memory_id) } : {})
    })) });
  }

  // 自动审核这几天替你定下的：GET /v1/candidates/decisions?days=7
  if (request.method === "GET" && id === "decisions" && !action) {
    const scopeError = requireScope(auth.profile, "memory:read");
    if (scopeError) return scopeError;
    const days = readPositiveInt(url.searchParams.get("days"), 7, 31);
    const rows = await listJudgeDecisionsSince(env.DB, {
      namespace,
      sinceIso: new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString(),
      limit: readPositiveInt(url.searchParams.get("limit"), 200, 500)
    });
    // auto_review 告诉审核页 clef 每天自动审开没开 (后台设置里的开关)。
    return json({ data: rows.map(toJudgeDecisionRecord), auto_review: isClefReviewOn(env) ? "clef" : null });
  }

  // 候选挂的原话：GET /v1/candidates/:id/sources。导入的旧聊天也在这里查得到 (getMessagesByIds 会去 imported_messages 找)。
  if (request.method === "GET" && id && action === "sources") {
    const readError = requireScope(auth.profile, "memory:read");
    if (readError) return readError;
    const candidate = await getMemoryCandidateById(env.DB, { namespace, id });
    if (!candidate) return openAiError("Candidate not found", 404);
    const ids = parseJsonArray(candidate.source_message_ids).slice(0, 90);
    const messages = await getMessagesByIds(env.DB, { namespace, ids });
    return json({
      data: {
        messages: messages.map((message) => ({
          id: message.id,
          role: message.role,
          created_at: message.created_at,
          content: message.content
        })),
        missing: Math.max(ids.length - messages.length, 0)
      }
    });
  }

  const scopeError = requireScope(auth.profile, "memory:write");
  if (scopeError) return scopeError;
  if (!id || request.method !== "POST") return openAiError("Not found", 404);

  const candidate = await getMemoryCandidateById(env.DB, { namespace, id });
  if (!candidate) return openAiError("Candidate not found", 404);
  if (candidate.source === DREAM_MONTHLY_REVIEW_SOURCE) {
    if (auth.keyName !== "CHATBOX_API_KEY" && auth.keyName !== "DEBUG_API_KEY") {
      return openAiError("Use the admin review page to decide this monthly suggestion.", 403);
    }
    if (action === "approve") {
      try {
        const memoryId = await approveMonthlyMemoryReview(env, candidate);
        const updated = await getMemoryCandidateById(env.DB, { namespace, id });
        return json({ data: { candidate: updated ? toCandidateApiRecord(updated) : null, memory_id: memoryId } });
      } catch (error) {
        if (error instanceof MonthlyReviewHandWrittenError) return openAiError(error.message, 409);
        return openAiError("The monthly suggestion or a source memory changed. Reload the review page.", 409);
      }
    }
    if (action !== "discard") return openAiError("Approve or discard the monthly suggestion.", 409);
  }
  const body = (await readJsonObject(request)) ?? {};
  const content = readString(body.content) || candidate.content;
  const suppliedType = readString(body.type);
  const type = suppliedType && suppliedType !== candidate.type ? clampMemoryType(suppliedType, "note") : candidate.type;
  const factKey = body.fact_key === null ? null : readString(body.fact_key) ?? candidate.fact_key;
  const confidence = readNumber(body.confidence, candidate.confidence);
  const importance = readNumber(body.importance, candidate.importance);
  const tags = Array.isArray(body.tags) ? readStringArray(body.tags)
    : candidate.tags === null ? undefined : parseJsonArray(candidate.tags);
  const sourceMessageIds = Array.isArray(body.source_message_ids)
    ? await retainedMessageIds(env.DB, namespace, readStringArray(body.source_message_ids))
    : parseJsonArray(candidate.source_message_ids);

  const provenance = reviewedOrigin(candidate, "review", content !== candidate.content || Array.isArray(body.source_message_ids));
  if (action === "undo") {
    const result = await undoJudgeDecision(env, namespace, candidate);
    if (!result.ok) return openAiError(result.error, result.httpStatus);
    return json({
      data: {
        candidate: result.candidate ? toJudgeDecisionRecord(result.candidate) : null,
        status: result.status,
        memory_id: result.memoryId,
        ...(result.restoredId ? { restored_id: result.restoredId } : {})
      }
    });
  }

  const daily = parseOrigin(candidate.provenance)?.daily_decision;
  if (daily && candidate.status === "pending" && ["approve", "discard", "merge", "supersede"].includes(action ?? "")) {
    if (action === "merge" || action === "supersede") {
      return openAiError("A daily decision can be saved or discarded.", 409);
    }
    if (action === "approve" && (content !== candidate.content || type !== candidate.type)) {
      return openAiError("A daily decision is saved as written. Discard it to drop it.", 409);
    }
    const result = await reviewDailyDecisionByHand(env, candidate, daily, {
      approve: action === "approve", actor: "review", sourceIds: parseJsonArray(candidate.source_message_ids),
      note: readString(body.decision_note) || (action === "approve" ? "Saved on review." : "discarded")
    });
    if (!result.ok) return openAiError(result.error, 409);
    const updated = await getMemoryCandidateById(env.DB, { namespace, id });
    const record = updated ? toCandidateApiRecord(updated) : null;
    return json({ data: action === "approve" ? { candidate: record, memory_id: result.memoryId } : record });
  }

  if (candidate.source === UNCLASSIFIED_DREAM_SOURCE || provenance.proposed_operation) {
    if (action === "discard" && candidate.source === UNCLASSIFIED_DREAM_SOURCE && candidate.status === "pending") {
      const result = await settlePendingCandidate(env.DB, candidate, {
        status: "discarded", note: readString(body.decision_note) || "discarded"
      }).run();
      if (!result.meta.changes) return openAiError("Candidate changed during review. Reload and try again.", 409);
      const updated = await getMemoryCandidateById(env.DB, { namespace, id });
      return json({ data: updated ? toCandidateApiRecord(updated) : null });
    }
    if (action === "approve" && candidate.status === "approved") {
      return json({ data: { candidate: toCandidateApiRecord(candidate), memory_id: candidate.target_memory_id } });
    }
    if (action === "approve" && candidate.source === UNCLASSIFIED_DREAM_SOURCE && candidate.status === "pending") {
      if (content !== candidate.content || type !== candidate.type) {
        return openAiError("This Dream proposal can only be kept as written. Discard it to drop it.", 409);
      }
      try {
        const memoryId = await keepOperationAsNewMemory(env, candidate, {
          tags, sourceIds: parseJsonArray(candidate.source_message_ids), reviewer: "review",
          note: readString(body.decision_note) || "Kept as a new memory on review."
        });
        const updated = await getMemoryCandidateById(env.DB, { namespace, id });
        return json({ data: { candidate: updated ? toCandidateApiRecord(updated) : null, memory_id: memoryId, action: "added" } });
      } catch {
        return openAiError("The proposal or its cited messages changed during review. Reload and try again.", 409);
      }
    }
    if (["approve", "discard", "merge", "supersede"].includes(action ?? "")) {
      return openAiError(candidate.status === "pending"
        ? "This Dream proposal can be kept as a new memory or discarded."
        : "This Dream proposal has already been reviewed.", 409);
    }
  }

  if (action === "discard") {
    if (candidate.status === "discarded") return json({ data: toCandidateApiRecord(candidate) });
    const result = await settlePendingCandidate(env.DB, candidate, {
      status: "discarded", note: readString(body.decision_note) || "discarded"
    }).run();
    if (!result.meta.changes) return openAiError("Candidate changed during review. Reload and try again.", 409);
    const updated = await getMemoryCandidateById(env.DB, { namespace, id });
    return json({ data: updated ? toCandidateApiRecord(updated) : null });
  }

  if (action !== "approve" && action !== "merge" && action !== "supersede") return openAiError("Not found", 404);
  const merge = action !== "approve";
  const imported = isImportCandidateSource(candidate.source);
  const archived = candidate.source === "dream_delete";
  const saveNew = body.save_new === true;
  const note = readString(body.decision_note) || (merge ? "merged" : "approved");
  let memoryId = candidate.target_memory_id;
  if (candidate.status === "pending") {
    const requested = readString(body.target_id);
    if (merge && !requested) return openAiError("target_id is required", 400);
    if (archived && (saveNew || merge || requested)) return openAiError("Approve or discard the proposed archive.", 409);
    const legacy = !saveNew && !requested && candidate.source === "dream_update" && !candidate.target_memory_id
      ? await loadCandidateTarget(env, candidate) : null;
    const proposedTarget = saveNew ? null : requested ?? legacy?.id ?? (
      archived || imported || candidate.source === "dream_update" ? candidate.target_memory_id : null);
    if (!saveNew && candidate.source === "dream_update" && !proposedTarget) {
      return openAiError("The target is missing. Approve as a separate memory to keep this text.", 409);
    }
    const target = proposedTarget ? await getMemoryById(env.DB, { namespace, id: proposedTarget }) : null;
    const active = target?.status === "active" && target.version_status !== "superseded";
    if (proposedTarget && !active && (!imported || requested)) {
      return openAiError("The target changed. Reload or approve as a separate memory.", 409);
    }
    if (target && isScopedDecisionRecord(target)) return openAiError("Record a new scoped decision to change it.", 409);
    const importDay = imported ? await getImportCandidateDay(env.DB, { candidateId: candidate.id }) : null;
    const createdAt = importDay && /^\d{4}-\d{2}-\d{2}$/.test(importDay) ? `${importDay}T12:00:00.000Z` : null;
    const write = candidateApprovalWrite(env.DB, candidate, {
      source: candidate.source, note, target: archived ? target : null, status: merge ? "merged" : "approved"
    });
    try {
      memoryId = await approveCandidate(env, namespace, {
        ...candidate, content, type, fact_key: factKey,
        confidence: merge && target ? Math.max(confidence, target.confidence) : confidence,
        importance: merge && target ? Math.max(importance, target.importance) : importance
      }, tags, sourceMessageIds, "review", write, {
        approval: "explicit", createdAt, replaces: active ? proposedTarget : null, provenance,
        mode: saveNew || imported || !isClefReviewOn(env) ? "save_new" : "review"
      });
    } catch (error) {
      const message = error instanceof Error && error.message.startsWith("Keep the current state")
        ? error.message : "Candidate or target changed, or the write could not be reviewed. Reload and try again.";
      return openAiError(message, 409);
    }
  } else if (!memoryId || candidate.status !== (merge ? "merged" : "approved")) {
    return openAiError("Candidate has already been decided.", 409);
  }

  const updated = await getMemoryCandidateById(env.DB, { namespace, id });
  const record = updated ? toCandidateApiRecord(updated) : null;
  if (archived || !memoryId) return json({ data: { candidate: record, memory_id: memoryId } });
  const [lifecycle] = await fetchMemoryLifecycleRows(env.DB, [memoryId]);
  const reused = updated?.decision_note?.startsWith("reused: ");
  const supersededId = reused ? null : lifecycle?.supersedes_id;
  const memory = action === "merge" ? await getMemoryById(env.DB, { namespace, id: memoryId }) : null;
  return json({ data: { candidate: record, memory_id: memoryId,
    action: reused ? "reused" : supersededId ? "superseded" : "created",
    ...(supersededId ? { superseded_id: supersededId } : {}),
    ...(memory ? { memory: toMemoryApiRecord(memory, undefined, lifecycle) } : {})
  } });
}

