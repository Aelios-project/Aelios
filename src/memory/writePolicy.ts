import { fetchMemoriesWithLifecycleByIds, type MemoryWithLifecycle } from "../db/memories";
import type { CandidateApprovalWrite } from "../db/v2/candidateReview";
import { getActiveMemoryByFactKey, insertMemoryVersion, markMemorySeen, supersedeMemory, type NewMemoryVersion } from "../db/v2/memories";
import type { Env, MessageRecord } from "../types";
import { neutralizeMemoryTags } from "../utils/sanitize";
import { readNumber } from "../utils/request";
import { reviewMemoryMatches } from "./clefJudge";
import { isScopedDecisionRecord } from "./currentState/store";
import { withDreamModelDeadline } from "./dream/modelCall";
import { isWorldKnowledge, storedMemoryType } from "./canonicalTypes";
import { isHandWrittenMemory } from "./rewriteGuard";
import { compareValidityTimes, normalizeValidityDate, sameValidityTime } from "./validity";
import { searchVectorMemories } from "./vectorStore";

// A replacement holds the current state with its qualifiers. 120 cut real states short (a subscription line-up with
// its dates and plans ran ~140 CJK characters), so approving such an update failed.
export const MEMORY_REWRITE_LIMIT = 200;

export type MemoryWriteResult =
  | { action: "created" | "reused" | "replaced"; id: string; replaced: string | null }
  // 自动审核 (review 模式且 dropIfHandWritten) 撞上一条手写记忆：Clef 判成同一件事或要改它。手写记忆不改、也不另存一份，
  // 调用方把候选作废 (approveCandidate)；id 是那条手写记忆。
  | { action: "covered_by_handwritten"; id: string; replaced: null }
  | { action: "needs_decision"; candidates: Array<{
      id: string; content: string; fact_key: string | null; score: number | null;
      valid_as_of: string | null; valid_until: string | null;
    }> };

type WriteInput = NewMemoryVersion & {
  mode: "confirm" | "save_new" | "review";
  replaces?: string | null;
  reason?: string | null;
  evidence?: MessageRecord[];
  approval?: CandidateApprovalWrite;
  deadlineAt?: number;
  /**
   * 只有自动审核 (approveCandidate 的 "automatic") 传 true：review 模式撞上手写记忆时返回 covered_by_handwritten，
   * 由调用方作废候选。默认 false 就是改动前的行为 (另存一条并存)，手写记忆两种情况下都不会被改。
   */
  dropIfHandWritten?: boolean;
  /**
   * 世界知识自己的通道 (MCP remember 写 type=world_fact、调用方明写了 fact_key) 传 true：同一个 key 已有一条
   * 有效、未置顶的世界知识时，正文相同就沿用并刷新它的闲置计时 (last_seen_at)，正文不同就直接替换成新版本，
   * 不再返回 needs_decision。别的情况 (key 不同只是相似、置顶、非世界知识) 照旧。
   */
  refreshWorldFactByKey?: boolean;
};

/** 这次写入是不是世界知识通道按 key 刷新：自己是世界知识、明写了 key、那条 key 的有效条目也是世界知识。 */
function refreshesWorldFact(input: WriteInput, row: MemoryWithLifecycle): boolean {
  const key = row.record.fact_key ?? row.lifecycle?.fact_key;
  return Boolean(input.refreshWorldFactByKey && input.factKey && key === input.factKey &&
    writesWorldKnowledge(input) && isWorldKnowledge(row.record));
}

function isCurrent({ record }: MemoryWithLifecycle): boolean {
  return record.status === "active" && record.version_status !== "superseded";
}

function sameWindow(input: NewMemoryVersion, row: MemoryWithLifecycle): boolean {
  return sameValidityTime(input.validAsOf, row.lifecycle?.valid_as_of) &&
    sameValidityTime(input.validUntil, row.lifecycle?.valid_until);
}

function sameState(input: NewMemoryVersion, row: MemoryWithLifecycle): boolean {
  return row.record.content.trim() === input.content && sameWindow(input, row);
}

// 世界知识不接受自动改写 (只由它自己的通道重新写入)；判重本来也不会把它提名给别类的写入 (findWriteMatches)。
function canRewriteAutomatically(row: MemoryWithLifecycle): boolean {
  return !row.record.pinned && !isWorldKnowledge(row.record) &&
    !isHandWrittenMemory(row.record) && !isScopedDecisionRecord(row.record);
}

/** 这次写入落库后是不是世界知识 (和 insertMemoryVersion 用同一个 storedMemoryType 判断)。 */
function writesWorldKnowledge(input: NewMemoryVersion): boolean {
  return isWorldKnowledge({ type: storedMemoryType(input.type, "fact", input.allowWorldFact) });
}

function isLive(row: MemoryWithLifecycle, now: string): boolean {
  const end = row.lifecycle?.valid_until;
  return !end || compareValidityTimes(end, now) > 0;
}

async function latestRowId(db: D1Database, namespace: string): Promise<number> {
  const row = await db.prepare("SELECT COALESCE(MAX(rowid), 0) AS row_id FROM memories WHERE namespace=?")
    .bind(namespace).first<{ row_id: number }>();
  return row?.row_id ?? 0;
}

async function findWriteMatches(env: Env, input: WriteInput, afterRowId: number | null) {
  const threshold = Math.min(1, Math.max(0, readNumber(env.DEDUP_COSINE, 0.85)));
  const { namespace, content } = input;
  const [exact, keyed, vectors, concurrent] = await Promise.all([
    env.DB.prepare(`SELECT m.id FROM memories m LEFT JOIN memory_lifecycle lc ON lc.memory_id=m.id
      WHERE m.namespace=? AND m.content=? AND (m.status='active'
        OR (m.status='archived' AND lc.review_reason='valid_until_elapsed' AND ? IS NOT NULL))
      ORDER BY m.status='active' DESC, m.created_at, m.id LIMIT 20`)
      .bind(namespace, content, input.validUntil ?? null).all<{ id: string }>(),
    input.factKey ? getActiveMemoryByFactKey(env.DB, { namespace, factKey: input.factKey }) : null,
    input.mode !== "save_new" && env.AI && env.VECTORIZE
      ? searchVectorMemories(env, { namespace, query: content, topK: 6 }).catch(() => {
          console.warn("memory write: vector nominations unavailable");
          return [];
        })
      : [],
    afterRowId === null ? null : env.DB.prepare(`SELECT id FROM memories WHERE namespace=? AND rowid>?
      AND status='active' ORDER BY rowid DESC LIMIT 6`).bind(namespace, afterRowId).all<{ id: string }>()
  ]);
  const scores = new Map(vectors.filter(hit => (hit.score ?? 0) >= threshold).map(hit => [hit.id, hit.score ?? null]));
  const ids = [...new Set([
    ...exact.results.map(row => row.id), ...(keyed ? [keyed.id] : []), ...scores.keys(),
    ...(concurrent?.results.map(row => row.id) ?? [])
  ])];
  const rows = await fetchMemoriesWithLifecycleByIds(env.DB, { namespace, ids });
  // 判重不跨类别：世界知识只和世界知识比，其他记忆不拿世界知识当候选 (同 key、同正文、向量相似、并发写入四路都一样)。
  const world = writesWorldKnowledge(input);
  const byId = new Map(rows.filter(row => isWorldKnowledge(row.record) === world).filter(row => isCurrent(row) || (
    row.record.status === "archived" && row.lifecycle?.review_reason === "valid_until_elapsed" &&
    Boolean(input.validUntil) && sameState(input, row)
  )).map(row => [row.record.id, row]));
  return {
    keyedId: keyed?.id,
    candidates: ids.flatMap(id => {
      const row = byId.get(id);
      return row ? [{ row, score: scores.get(id) ?? null }] : [];
    })
  };
}

async function reuse(env: Env, input: WriteInput, row: MemoryWithLifecycle): Promise<MemoryWriteResult> {
  // 同一个 key 又学到一模一样的世界知识：内容没变，只把「再次出现」记上，60 天闲置计时 (listStaleWorldFacts)
  // 从现在重新算。用 last_seen_at 而不是 updated_at：updated_at 是内容变化的时间，别处 (版本核对、撤回、整理) 靠它。
  if (!input.approval && refreshesWorldFact(input, row)) await markMemorySeen(env.DB, { namespace: input.namespace, id: row.record.id });
  if (input.approval) {
    const guard = env.DB.prepare(`SELECT CASE WHEN EXISTS (SELECT 1 FROM memories
      WHERE namespace=? AND id=? AND content=? AND updated_at=? AND status=?)
      THEN 1 ELSE json('memory reuse changed') END`)
      .bind(input.namespace, row.record.id, row.record.content, row.record.updated_at, row.record.status);
    await env.DB.batch([input.approval.guard, guard, input.approval.complete(row.record.id, true)]);
  }
  return { action: "reused", id: row.record.id, replaced: null };
}

async function replace(env: Env, input: WriteInput, target: MemoryWithLifecycle, freshWrite = false): Promise<MemoryWriteResult> {
  if (isScopedDecisionRecord(target.record)) throw new Error("Record a new scoped decision to change its current state.");
  if (sameState(input, target) && input.tags === undefined && !input.authoredBy && !input.responseTendency &&
    (!input.type || input.type === target.record.type)) return reuse(env, input, target);
  // freshWrite：世界知识通道按 key 刷新，新正文是一次完整的新写入 (长度由 remember 自己的上限管)，不是改写。
  if (!freshWrite && [...input.content].length > MEMORY_REWRITE_LIMIT) {
    throw new Error(`Keep the current state and its qualifiers within ${MEMORY_REWRITE_LIMIT} characters.`);
  }
  const { record, lifecycle } = target;
  const validUntil = input.validUntil ?? lifecycle?.valid_until ?? null;
  const keepEnd = validUntil && compareValidityTimes(validUntil, input.validAsOf ?? new Date().toISOString()) > 0;
  const written = await supersedeMemory(env, {
    ...input,
    oldId: record.id,
    expectedVersion: { updatedAt: record.updated_at, content: record.content,
      validAsOf: lifecycle?.valid_as_of ?? null, validUntil: lifecycle?.valid_until ?? null },
    newContent: input.content,
    newType: input.type,
    newFactKey: input.factKey ?? record.fact_key ?? lifecycle?.fact_key,
    validUntil: input.validUntil ?? (keepEnd ? validUntil : null)
  }, input.approval);
  return { action: "replaced", id: written.newId, replaced: record.id };
}

async function replaceById(env: Env, input: WriteInput, id: string, judgedTarget?: MemoryWithLifecycle, freshWrite = false): Promise<MemoryWriteResult> {
  const load = async (memoryId: string) => (await fetchMemoriesWithLifecycleByIds(env.DB, {
    namespace: input.namespace, ids: [memoryId]
  }))[0];
  const replay = async (target: MemoryWithLifecycle) => {
    const successorId = target.record.superseded_by ?? target.lifecycle?.superseded_by_id;
    const successor = successorId ? await load(successorId) : undefined;
    if (successor?.record.content.trim() === input.content &&
      sameValidityTime(input.validAsOf, successor.lifecycle?.valid_as_of) &&
      (!input.validUntil || sameValidityTime(input.validUntil, successor.lifecycle?.valid_until)) &&
      (input.tags === undefined || JSON.stringify(input.tags) === successor.record.tags)) {
      return reuse(env, input, successor);
    }
    throw new Error("Replacement target has changed. Read the current memory before replacing it.");
  };
  const target = judgedTarget ?? await load(id);
  if (!target) throw new Error("Replacement target not found in this namespace.");
  if (!isCurrent(target)) return replay(target);
  try {
    return await replace(env, input, target, freshWrite);
  } catch (error) {
    const latest = await load(id);
    if (latest?.record.status === "superseded") return replay(latest);
    throw error;
  }
}

export async function writeMemory(env: Env, proposed: WriteInput): Promise<MemoryWriteResult> {
  // Callers differ (MCP remember cleans fully before this; candidate approval may carry an edit made by hand on the
  // review page), so only the lossless step runs here: forged tags are neutralized, nothing is removed or redacted.
  const input = { ...proposed, content: neutralizeMemoryTags(proposed.content).trim(),
    validAsOf: normalizeValidityDate(proposed.validAsOf), validUntil: normalizeValidityDate(proposed.validUntil) };
  if (!input.content) throw new Error("content is required");
  if (input.replaces) return replaceById(env, input, input.replaces);

  const { namespace } = input;
  let afterRowId: number | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const snapshot = await latestRowId(env.DB, namespace);
    const { candidates, keyedId } = await findWriteMatches(env, input, afterRowId);
    const exact = candidates.find(({ row }) => sameState(input, row));
    if (exact) return reuse(env, input, exact.row);

    const now = new Date().toISOString();
    const plausible = candidates.filter(({ row }) => isCurrent(row) && isLive(row, now));
    // 世界知识通道：同一个 key 的有效世界知识 (未置顶) 直接换成新学到的说法，旧的留作 superseded 历史。
    // 只认 key 命中；key 不同、只是相似或正文相同的照旧走下面的 needs_decision。
    const keyed = input.mode === "confirm" && keyedId
      ? plausible.find(({ row }) => row.record.id === keyedId && !row.record.pinned && refreshesWorldFact(input, row)) : undefined;
    if (keyed) return replaceById(env, input, keyed.row.record.id, keyed.row, true);
    if (input.mode === "confirm" && plausible.length > 0) {
      return { action: "needs_decision", candidates: plausible.map(({ row, score }) => ({
        id: row.record.id, content: row.record.content, fact_key: row.record.fact_key ?? row.lifecycle?.fact_key ?? null,
        valid_as_of: row.lifecycle?.valid_as_of ?? null, valid_until: row.lifecycle?.valid_until ?? null, score
      })) };
    }

    if (input.mode === "review" && plausible.length > 0 && env.AI) {
      const timeout = Math.min(12_000, input.deadlineAt === undefined ? Infinity : input.deadlineAt - Date.now());
      const decisions = await withDreamModelDeadline(signal => reviewMemoryMatches(env, input, plausible.map(({ row }) => ({
        content: row.record.content,
        valid_as_of: row.lifecycle?.valid_as_of,
        valid_until: row.lifecycle?.valid_until,
        can_update: canRewriteAutomatically(row) && Boolean(input.evidence?.length),
        // 自动审核时手写记忆也问「是不是要改它」，只为认出这次提议会不会碰它；永远不会真的去改 (见下面 covered)。
        // 只在要探问时才带这个键，其他条目发给 Clef 的内容和以前一样。
        ...(input.dropIfHandWritten && isHandWrittenMemory(row.record) && input.evidence?.length ? { probe_update: true } : {})
      })), signal), timeout);
      // 完全是同一件事 (含有效期) 照旧沿用那条，手写的也一样：不改它、也不多存一份。
      const duplicate = plausible.find(({ row }, index) => decisions[index] === "same" && sameWindow(input, row));
      if (duplicate) return reuse(env, input, duplicate.row);
      // 撞上手写记忆 (同一件事但有效期不同，或要改它)：手写记忆优先，自动整理既不改它也不另存一份，提议作废。
      // 判成无关 (含拿不准) 照常往下走；Clef 出错或超时在上面就抛出，候选留着下次再审。
      // 显式批准 (人、助手明确点的) 不走这里，照旧另存一条。
      const covered = input.dropIfHandWritten && plausible.find(({ row }, index) => isHandWrittenMemory(row.record) &&
        (decisions[index] === "same" || decisions[index] === "update"));
      if (covered) return { action: "covered_by_handwritten", id: covered.row.record.id, replaced: null };
      const updates = plausible.filter(({ row }, index) => decisions[index] === "update" &&
        canRewriteAutomatically(row) && Boolean(input.evidence?.length));
      if (updates.length === 1) return replaceById(env, { ...input, factKey: undefined }, updates[0].row.record.id, updates[0].row);
    }

    const guard = env.DB.prepare(`SELECT CASE WHEN COALESCE(MAX(rowid),0)=? THEN 1 ELSE json('memory write changed') END
      FROM memories WHERE namespace=?`).bind(snapshot, namespace);
    try {
      const id = await insertMemoryVersion(env, { ...input, factKey: keyedId ? null : input.factKey }, [guard], input.approval);
      return { action: "created", id, replaced: null };
    } catch (error) {
      if (!String(error).includes("malformed JSON") || await latestRowId(env.DB, namespace) === snapshot) throw error;
      afterRowId = snapshot;
    }
  }
  throw new Error("Concurrent memory writes changed the candidate set. Retry the write.");
}
