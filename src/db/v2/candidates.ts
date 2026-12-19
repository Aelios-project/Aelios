import type { MemoryProvenance } from "../../memory/provenance";
import { sha256Hex } from "../../utils/hash";
import { storedMemoryType } from "../../memory/canonicalTypes";
import { newId } from "../../utils/ids";
import { nowIso } from "../../utils/time";
import { neutralizeMemoryTags } from "../../utils/sanitize";

export interface MemoryCandidateRow {
  provenance?: string | null;
  id: string;
  namespace: string;
  type: string;
  content: string;
  fact_key: string | null;
  confidence: number;
  importance: number;
  tags: string | null;
  source_message_ids: string | null;
  source: string;
  status: string;
  target_memory_id: string | null;
  decision_note: string | null;
  created_at: string;
  updated_at: string;
  // 抽取时提出的有效时间，批准时带到记忆上 (0036)。
  valid_from?: string | null;
  valid_until?: string | null;
}

export interface CreateMemoryCandidateInput {
  provenance?: MemoryProvenance;
  namespace: string;
  type: string;
  content: string;
  factKey?: string | null;
  confidence?: number;
  importance?: number;
  tags?: string[];
  sourceMessageIds?: string[];
  source?: string;
  targetMemoryId?: string | null;
  decisionNote?: string | null;
  validFrom?: string | null;
  validUntil?: string | null;
  allowWorldFact?: boolean;
}

/** Model-written candidate fields that end up in memories: forged tags neutralized (lossless, idempotent). */
export function neutralizeCandidate<T extends { content: string; factKey?: string | null; tags?: string[] }>(input: T): T {
  return {
    ...input,
    content: neutralizeMemoryTags(input.content),
    ...(input.factKey ? { factKey: neutralizeMemoryTags(input.factKey) } : {}),
    ...(input.tags ? { tags: input.tags.map(neutralizeMemoryTags) } : {})
  };
}

export async function createMemoryCandidate(
  db: D1Database,
  proposed: CreateMemoryCandidateInput,
  guard?: D1PreparedStatement
): Promise<MemoryCandidateRow> {
  // Candidates are model-written (dream, rolling extraction): forged tags neutralized before ids and dedup use the text.
  const input = neutralizeCandidate(proposed);
  // 幂等闸：同一 namespace 下已有等价的 pending 候选就直接复用，不再入队。
  // dream 每晚重跑会对同一目标反复提删除/更新提案，没有这道闸队列会被灌满重复项。
  const observed = input.provenance?.creation_mode === "dream_derived";
  const dailyDecision = input.provenance?.daily_decision;
  let id = newId("cand");
  if (dailyDecision) {
    id = `cand_${(await sha256Hex(JSON.stringify([input.namespace, dailyDecision.scope_key, dailyDecision.date]))).slice(0, 32)}`;
  } else if (observed) {
    const refs = input.sourceMessageIds?.length ? input.sourceMessageIds : input.provenance?.inputs;
    const target = input.source === "dream_extract" ? null : input.targetMemoryId;
    const op = input.provenance?.proposed_operation;
    const signature = [input.namespace, input.source, input.content, input.factKey, target, [...new Set(refs)].sort(), ...(op ? [op] : [])];
    id = `cand_${(await sha256Hex(JSON.stringify(signature))).slice(0, 32)}`;
  }
  const dup = dailyDecision ? null : observed ? await getMemoryCandidateById(db, { namespace: input.namespace, id }) : input.targetMemoryId
    ? await db
        .prepare(
          `SELECT * FROM memory_candidates
           WHERE namespace = ? AND status = 'pending' AND source = ? AND target_memory_id = ?
           LIMIT 1`
        )
        .bind(input.namespace, input.source ?? "extract", input.targetMemoryId)
        .first<MemoryCandidateRow>()
    : await db
        .prepare(
          `SELECT * FROM memory_candidates
           WHERE namespace = ? AND status = 'pending' AND source = ? AND content = ?
           LIMIT 1`
        )
        .bind(input.namespace, input.source ?? "extract", input.content)
        .first<MemoryCandidateRow>();
  if (dup) return dup;

  const { record, statement } = bindMemoryCandidateInsert(db, input, id);
  if (guard) await db.batch([guard, statement]);
  else await statement.run();

  return dailyDecision ? await getMemoryCandidateById(db, { namespace: input.namespace, id }) ?? record : record;
}

export function bindMemoryCandidateInsert(db: D1Database, proposed: CreateMemoryCandidateInput, id = newId("cand")) {
  const input = neutralizeCandidate(proposed);
  const now = nowIso();
  const record: MemoryCandidateRow = {
    id,
    provenance: JSON.stringify(input.provenance) ?? null,
    namespace: input.namespace,
    type: storedMemoryType(input.type, "note", input.allowWorldFact),
    content: input.content,
    fact_key: input.factKey ?? null,
    confidence: input.confidence ?? 0.5,
    importance: input.importance ?? 0.5,
    tags: input.tags === undefined ? null : JSON.stringify(input.tags),
    source_message_ids: JSON.stringify(input.sourceMessageIds ?? []),
    source: input.source ?? "extract",
    status: "pending",
    target_memory_id: input.targetMemoryId ?? null,
    decision_note: input.decisionNote ?? null,
    created_at: now,
    updated_at: now,
    valid_from: input.validFrom ?? null,
    valid_until: input.validUntil ?? null
  };

  const conflict = input.provenance?.daily_decision ? `ON CONFLICT(id) DO UPDATE SET
    type=excluded.type, content=excluded.content, confidence=excluded.confidence, importance=excluded.importance,
    tags=excluded.tags, source_message_ids=excluded.source_message_ids, source=excluded.source,
    provenance=CASE WHEN json_extract(excluded.provenance,'$.daily_decision.at') =
      json_extract(memory_candidates.provenance,'$.daily_decision.at')
      THEN json_set(excluded.provenance,'$.daily_decision.ambiguous',json('true')) ELSE excluded.provenance END,
    decision_note=NULL, updated_at=excluded.updated_at, valid_from=excluded.valid_from, valid_until=excluded.valid_until
    WHERE memory_candidates.status='pending' AND (
      json_extract(excluded.provenance,'$.daily_decision.at') > json_extract(memory_candidates.provenance,'$.daily_decision.at')
      OR (json_extract(excluded.provenance,'$.daily_decision.at') = json_extract(memory_candidates.provenance,'$.daily_decision.at')
        AND json_extract(excluded.provenance,'$.daily_decision.value') <> json_extract(memory_candidates.provenance,'$.daily_decision.value'))
    )` : "ON CONFLICT(id) DO NOTHING";
  const statement = db
    .prepare(
      `INSERT INTO memory_candidates (
        id, namespace, type, content, fact_key, confidence, importance, tags,
        source_message_ids, source, status, target_memory_id, decision_note,
        created_at, updated_at, provenance, valid_from, valid_until
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ${conflict}`
    )
    .bind(
      record.id,
      record.namespace,
      record.type,
      record.content,
      record.fact_key,
      record.confidence,
      record.importance,
      record.tags,
      record.source_message_ids,
      record.source,
      record.status,
      record.target_memory_id,
      record.decision_note,
      record.created_at,
      record.updated_at, record.provenance ?? null,
      record.valid_from ?? null, record.valid_until ?? null
    );
  return { record, statement };
}

// source 过滤：excludeSources 不要这些来源，onlySources 只要这些来源。
// 导入的候选 (import_chat / import_entries) 数量可能上千，夜里的自动审、助手审核、日常审核队列都得在查询里就把它们排掉，
// 不然取前 100 条全是导入的，日常候选永远轮不到。
function sourceFilterSql(input: { excludeSources?: readonly string[]; onlySources?: readonly string[] }): {
  sql: string;
  binds: string[];
} {
  if (input.onlySources && input.onlySources.length > 0) {
    return { sql: ` AND source IN (${input.onlySources.map(() => "?").join(", ")})`, binds: [...input.onlySources] };
  }
  if (input.excludeSources && input.excludeSources.length > 0) {
    return { sql: ` AND source NOT IN (${input.excludeSources.map(() => "?").join(", ")})`, binds: [...input.excludeSources] };
  }
  return { sql: "", binds: [] };
}

export async function listMemoryCandidates(
  db: D1Database,
  input: {
    namespace: string;
    status?: string;
    limit: number;
    excludeSources?: readonly string[];
    onlySources?: readonly string[];
    dailyDecisionsBefore?: string;
    /** 跳过带这条 decision_note 的 (夜审留给人的那些，免得每晚占着名额)。 */
    excludeDecisionNote?: string;
  }
): Promise<MemoryCandidateRow[]> {
  const limit = Math.min(Math.max(Math.floor(input.limit), 1), 200);
  const status = input.status ?? "pending";
  const filter = sourceFilterSql(input);
  const dateFilter = input.dailyDecisionsBefore ? ` AND (type <> 'decision' OR COALESCE(json_extract(
    CASE WHEN json_valid(provenance) THEN provenance END,'$.daily_decision.date'), '') < ?)` : "";
  const noteFilter = input.excludeDecisionNote ? " AND COALESCE(decision_note, '') <> ?" : "";
  const result = await db
    .prepare(
      `SELECT *
       FROM memory_candidates
       WHERE namespace = ? AND status = ?${filter.sql}${dateFilter}${noteFilter}
       ORDER BY confidence ASC, created_at DESC
       LIMIT ?`
    )
    .bind(input.namespace, status, ...filter.binds, ...(input.dailyDecisionsBefore ? [input.dailyDecisionsBefore] : []),
      ...(input.excludeDecisionNote ? [input.excludeDecisionNote] : []), limit)
    .all<MemoryCandidateRow>();
  return result.results ?? [];
}

export async function countMemoryCandidates(
  db: D1Database,
  input: { namespace: string; status?: string; excludeSources?: readonly string[]; onlySources?: readonly string[] }
): Promise<number> {
  const status = input.status ?? "pending";
  const filter = sourceFilterSql(input);
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(row_count), 0) AS count
       FROM memory_candidate_counts
       WHERE namespace = ? AND status = ?${filter.sql}`
    )
    .bind(input.namespace, status, ...filter.binds)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

// 梦境收成 (dream harvest)：当天被判过 (approved / discarded) 的候选，按判决时间倒序。
// excludeSources：导入的候选不是那晚的梦，收成页不列 (一批批完能有上千条)。
export async function listJudgedCandidatesInRange(
  db: D1Database,
  input: { namespace: string; startIso: string; endIso: string; limit?: number; excludeSources?: readonly string[] }
): Promise<MemoryCandidateRow[]> {
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 200), 1), 500);
  const filter = sourceFilterSql({ excludeSources: input.excludeSources });
  const result = await db
    .prepare(
      `SELECT *
       FROM memory_candidates
       WHERE namespace = ? AND status IN ('approved', 'discarded')
         AND updated_at >= ? AND updated_at < ?${filter.sql}
       ORDER BY updated_at DESC
       LIMIT ?`
    )
    .bind(input.namespace, input.startIso, input.endIso, ...filter.binds, limit)
    .all<MemoryCandidateRow>();
  return result.results ?? [];
}

// 自动审核的决定 (含撤回过的)，给后台"这周助手自己定的"清单用，按决定时间倒序。
export async function listJudgeDecisionsSince(
  db: D1Database,
  input: { namespace: string; sinceIso: string; limit?: number }
): Promise<MemoryCandidateRow[]> {
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 200), 1), 500);
  const result = await db
    .prepare(
      `SELECT *
       FROM memory_candidates
       WHERE namespace = ? AND status IN ('approved', 'discarded') AND updated_at >= ?
         AND (decision_note LIKE 'judge%' OR decision_note LIKE 'undo: judge%' OR decision_note LIKE 'reused: judge%')
       ORDER BY updated_at DESC
       LIMIT ?`
    )
    .bind(input.namespace, input.sinceIso, limit)
    .all<MemoryCandidateRow>();
  return result.results ?? [];
}

export async function getMemoryCandidateById(
  db: D1Database,
  input: { namespace: string; id: string }
): Promise<MemoryCandidateRow | null> {
  const row = await db
    .prepare("SELECT * FROM memory_candidates WHERE namespace = ? AND id = ?")
    .bind(input.namespace, input.id)
    .first<MemoryCandidateRow>();
  return row ?? null;
}

/** Recover a committed approval if delivery stopped before the candidate status was saved. */
export async function approvedCandidateMemory(db: D1Database, namespace: string, candidateId: string): Promise<string | null> {
  const row = await db.prepare(`SELECT id FROM memories WHERE namespace=? AND json_extract(provenance,'$.candidate_id')=?`)
    .bind(namespace, candidateId).first<{id:string}>();
  return row?.id ?? null;
}

export async function updateMemoryCandidateStatus(
  db: D1Database,
  input: { namespace: string; id: string; status: string; targetMemoryId?: string | null; decisionNote?: string | null }
): Promise<MemoryCandidateRow | null> {
  const now = nowIso();
  // target_memory_id / decision_note 只在调用方真的传了才写。以前是无条件 SET，
  // 调用方不传就等于抹成 NULL——judge 把 dream_update / dream_delete 候选 keep 回
  // pending 时就会丢掉指向的那条记忆，人工再 approve 就变成新建重复记忆而不是 supersede。
  // 显式传 null 仍然是清空，语义没变。
  const sets = ["status = ?"];
  const values: (string | null)[] = [input.status];
  if ("targetMemoryId" in input) {
    sets.push("target_memory_id = ?");
    values.push(input.targetMemoryId ?? null);
  }
  if ("decisionNote" in input) {
    sets.push("decision_note = ?");
    values.push(input.decisionNote ?? null);
  }
  sets.push("updated_at = ?");
  values.push(now);
  await db
    .prepare(
      `UPDATE memory_candidates
       SET ${sets.join(", ")}
       WHERE namespace = ? AND id = ?`
    )
    .bind(...values, input.namespace, input.id)
    .run();
  return getMemoryCandidateById(db, input);
}
