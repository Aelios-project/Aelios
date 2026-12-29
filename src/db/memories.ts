import { MONTHLY_MERGE_REASON, type MemoryProvenance } from "../memory/provenance";
import type { MemoryLifecycleRow, MemoryRecord } from "../types";
import { deleteFtsRow, insertMemoryFts, searchFtsIds, upsertMemoryFts } from "../memory/fts";
import { lexicalHitScore } from "../memory/queryShape";
import { saveMemoryRevision } from "./v2/revisions";
import { newId } from "../utils/ids";
import { nowIso } from "../utils/time";

export interface CreateMemoryInput {
  provenance?: MemoryProvenance;
  namespace: string;
  type: string;
  content: string;
  summary?: string | null;
  importance?: number;
  confidence?: number;
  status?: string;
  pinned?: boolean;
  tags?: string[];
  source?: string | null;
  sourceMessageIds?: string[];
  expiresAt?: string | null;
  /** 导入的记忆带着原来的日期。updated_at 仍是现在：过期按 updated_at 算。 */
  createdAt?: string | null;
}

export interface ListMemoryFilters {
  namespace: string;
  type?: string;
  /** 不要这一类 (列表默认把世界知识分开时用)。和 type 同时给时以 type 为准。 */
  excludeType?: string;
  status?: string;
  limit: number;
  offset?: number;
  cursor?: string | null;
}

export interface ListMemoryPage {
  records: MemoryRecord[];
  hasMore: boolean;
  nextOffset: number | null;
  nextCursor: string | null;
}

export interface MemoryListCursor {
  pinned: number;
  importance: number;
  updated_at: string;
  id: string;
}

const MEMORY_CURSOR_PREFIX = "k1:";

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(encoded: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((encoded.length + 3) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

export function encodeMemoryCursor(record: Pick<MemoryRecord, "pinned" | "importance" | "updated_at" | "id">): string {
  return `${MEMORY_CURSOR_PREFIX}${toBase64Url(JSON.stringify([record.pinned, record.importance, record.updated_at, record.id]))}`;
}

export function decodeMemoryCursor(raw: string | null | undefined): MemoryListCursor | null {
  if (!raw?.startsWith(MEMORY_CURSOR_PREFIX)) return null;
  const decoded = fromBase64Url(raw.slice(MEMORY_CURSOR_PREFIX.length));
  if (!decoded) return null;
  try {
    const parsed = JSON.parse(decoded) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 4) return null;
    const [pinned, importance, updatedAt, id] = parsed;
    if (typeof pinned !== "number" || !Number.isFinite(pinned)) return null;
    if (typeof importance !== "number" || !Number.isFinite(importance)) return null;
    if (typeof updatedAt !== "string" || !updatedAt) return null;
    if (typeof id !== "string" || !id) return null;
    return { pinned, importance, updated_at: updatedAt, id };
  } catch {
    return null;
  }
}

export interface UpdateMemoryInput {
  provenance?: MemoryProvenance;
  type?: string;
  content?: string;
  summary?: string | null;
  importance?: number;
  confidence?: number;
  status?: string;
  pinned?: boolean;
  tags?: string[];
  sourceMessageIds?: string[];
  expiresAt?: string | null;
}

export async function createMemory(db: D1Database, input: CreateMemoryInput): Promise<MemoryRecord> {
  const id = newId("mem");
  const now = nowIso();
  const vectorId = `mem_${id}`;
  const record: MemoryRecord = {
    id,
    namespace: input.namespace,
    type: input.type,
    content: input.content,
    summary: input.summary ?? null,
    importance: input.importance ?? 0.5,
    confidence: input.confidence ?? 0.8,
    status: input.status ?? "active",
    pinned: input.pinned ? 1 : 0,
    tags: JSON.stringify(input.tags ?? []),
    source: input.source ?? null,
    provenance: JSON.stringify(input.provenance) ?? null,
    source_message_ids: JSON.stringify(input.sourceMessageIds ?? []),
    vector_id: vectorId,
    last_recalled_at: null,
    recall_count: 0,
    created_at: input.createdAt || now,
    updated_at: now,
    expires_at: input.expiresAt ?? null
  };

  await db
    .prepare(
      `INSERT INTO memories (
        id, namespace, type, content, summary, importance, confidence, status,
        pinned, tags, source, source_message_ids, vector_id, created_at, updated_at, expires_at, provenance
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      record.id,
      record.namespace,
      record.type,
      record.content,
      record.summary,
      record.importance,
      record.confidence,
      record.status,
      record.pinned,
      record.tags,
      record.source,
      record.source_message_ids,
      record.vector_id,
      record.created_at,
      record.updated_at,
      record.expires_at, record.provenance ?? null
    )
    .run();

  await insertMemoryFts(db, { namespace: record.namespace, memoryId: record.id, content: record.content });
  return record;
}

export async function listMemoriesPage(db: D1Database, filters: ListMemoryFilters): Promise<ListMemoryPage> {
  let sql = "SELECT * FROM memories WHERE namespace = ?";
  const binds: unknown[] = [filters.namespace];

  if (filters.type) {
    sql += " AND type = ?";
    binds.push(filters.type);
  } else if (filters.excludeType) {
    sql += " AND type <> ?";
    binds.push(filters.excludeType);
  }

  if (filters.status) {
    sql += " AND status = ?";
    binds.push(filters.status);
  }

  const decodedCursor = filters.cursor ? decodeMemoryCursor(filters.cursor) : null;
  const offset = Math.max(Math.floor(filters.offset ?? 0), 0);
  const limit = Math.max(Math.floor(filters.limit), 1);

  if (decodedCursor) {
    sql += " AND (pinned, importance, updated_at, id) < (?, ?, ?, ?)";
    binds.push(decodedCursor.pinned, decodedCursor.importance, decodedCursor.updated_at, decodedCursor.id);
    sql += " ORDER BY pinned DESC, importance DESC, updated_at DESC, id DESC LIMIT ?";
    binds.push(limit + 1);
  } else {
    sql += " ORDER BY pinned DESC, importance DESC, updated_at DESC, id DESC LIMIT ? OFFSET ?";
    binds.push(limit + 1, offset);
  }

  const result = await db
    .prepare(sql)
    .bind(...binds)
    .all<MemoryRecord>();

  const rows = result.results ?? [];
  const records = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  const lastRecord = records.length > 0 ? records[records.length - 1] : null;

  return {
    records,
    hasMore,
    nextOffset: !decodedCursor && hasMore ? offset + records.length : null,
    nextCursor: hasMore && lastRecord ? encodeMemoryCursor(lastRecord) : null
  };
}

export async function listMemories(db: D1Database, filters: ListMemoryFilters): Promise<MemoryRecord[]> {
  const page = await listMemoriesPage(db, filters);
  return page.records;
}

export async function getMemoryById(
  db: D1Database,
  input: { namespace: string; id: string }
): Promise<MemoryRecord | null> {
  const record = await db
    .prepare("SELECT * FROM memories WHERE namespace = ? AND id = ?")
    .bind(input.namespace, input.id)
    .first<MemoryRecord>();

  return record ?? null;
}

// D1 hard limit is 100 bound params. namespace takes 1 slot; keep id batches at 90
// so total binds (1 + N) stay under the limit with headroom.
const FETCH_BY_IDS_BATCH_SIZE = 90;
/** D1 每条查询的绑定参数上限。 */
const D1_MAX_BOUND_PARAMETERS = 100;

export async function fetchMemoriesByIds(
  db: D1Database,
  input: { namespace: string; ids: string[] }
): Promise<MemoryRecord[]> {
  if (input.ids.length === 0) return [];

  const uniqueIds = [...new Set(input.ids.filter((id) => id.trim()))];
  if (uniqueIds.length === 0) return [];

  const rows: MemoryRecord[] = [];
  for (let index = 0; index < uniqueIds.length; index += FETCH_BY_IDS_BATCH_SIZE) {
    const batch = uniqueIds.slice(index, index + FETCH_BY_IDS_BATCH_SIZE);
    const placeholders = batch.map(() => "?").join(", ");
    const result = await db
      .prepare(`SELECT * FROM memories WHERE namespace = ? AND id IN (${placeholders})`)
      .bind(input.namespace, ...batch)
      .all<MemoryRecord>();
    rows.push(...(result.results ?? []));
  }
  return rows;
}

export interface MemoryWithLifecycle {
  record: MemoryRecord;
  lifecycle: MemoryLifecycleRow | null;
}

type MemoryLifecycleJoinRow = MemoryRecord & {
  lc_memory_id: string | null;
  lc_namespace: string | null;
  lc_fact_key: string | null;
  lc_supersedes_id: string | null;
  lc_superseded_by_id: string | null;
  lc_review_reason: string | null;
  lc_valid_as_of: string | null;
  lc_valid_until: string | null;
  lc_last_seen_at: string | null;
  lc_seen_count: number | null;
  lc_last_injected_at: string | null;
};

function toMemoryWithLifecycle(row: MemoryLifecycleJoinRow): MemoryWithLifecycle {
  const {
    lc_memory_id,
    lc_namespace,
    lc_fact_key,
    lc_supersedes_id,
    lc_superseded_by_id,
    lc_review_reason,
    lc_valid_as_of,
    lc_valid_until,
    lc_last_seen_at,
    lc_seen_count,
    lc_last_injected_at,
    ...record
  } = row;

  const lifecycle =
    lc_memory_id == null
      ? null
      : {
          memory_id: lc_memory_id,
          namespace: lc_namespace ?? record.namespace,
          fact_key: lc_fact_key,
          supersedes_id: lc_supersedes_id,
          superseded_by_id: lc_superseded_by_id,
          review_reason: lc_review_reason,
          valid_as_of: lc_valid_as_of,
          valid_until: lc_valid_until,
          last_seen_at: lc_last_seen_at,
          seen_count: lc_seen_count ?? 0,
          last_injected_at: lc_last_injected_at
        };

  return { record: record as MemoryRecord, lifecycle };
}

export async function fetchMemoriesWithLifecycleByIds(
  db: D1Database,
  input: { namespace: string; ids: string[] }
): Promise<MemoryWithLifecycle[]> {
  if (input.ids.length === 0) return [];

  const uniqueIds = [...new Set(input.ids.filter((id) => id.trim()))];
  if (uniqueIds.length === 0) return [];

  const rows: MemoryWithLifecycle[] = [];
  for (let index = 0; index < uniqueIds.length; index += FETCH_BY_IDS_BATCH_SIZE) {
    const batch = uniqueIds.slice(index, index + FETCH_BY_IDS_BATCH_SIZE);
    const placeholders = batch.map(() => "?").join(", ");
    const result = await db
      .prepare(
        `SELECT m.*,
          lc.memory_id AS lc_memory_id,
          lc.namespace AS lc_namespace,
          lc.fact_key AS lc_fact_key,
          lc.supersedes_id AS lc_supersedes_id,
          lc.superseded_by_id AS lc_superseded_by_id,
          lc.review_reason AS lc_review_reason,
          lc.valid_as_of AS lc_valid_as_of,
          lc.valid_until AS lc_valid_until,
          lc.last_seen_at AS lc_last_seen_at,
          lc.seen_count AS lc_seen_count,
          lc.last_injected_at AS lc_last_injected_at
         FROM memories m
         LEFT JOIN memory_lifecycle lc ON lc.memory_id = m.id
         WHERE m.namespace = ? AND m.id IN (${placeholders})`
      )
      .bind(input.namespace, ...batch)
      .all<MemoryLifecycleJoinRow>();
    rows.push(...(result.results ?? []).map(toMemoryWithLifecycle));
  }
  return rows;
}

export async function updateMemory(
  db: D1Database,
  input: {
    namespace: string;
    id: string;
    patch: UpdateMemoryInput;
    // 改了正文时旧文本存一版 (memory_revisions)：谁改的、为什么。
    revision?: { by?: string | null; reason?: string | null };
    // 仅校对：改正文不动 provenance 和 source_message_ids 两列，行上现在是什么就还是什么。
    keepOrigin?: boolean;
    // 这条记忆的 updated_at 还是这个值才写；变过就不写，返回 null。
    expectedUpdatedAt?: string;
  }
): Promise<MemoryRecord | null> {
  const revisionId = input.patch.content === undefined ? null : await saveMemoryRevision(db, {
      namespace: input.namespace,
      memoryId: input.id,
      nextContent: input.patch.content,
      replacedBy: input.revision?.by ?? null,
      reason: input.revision?.reason ?? "edit"
    });
  const contentChanged = revisionId !== null;
  const assignments: string[] = [];
  const binds: unknown[] = [];

  function set(column: string, value: unknown): void {
    assignments.push(`${column} = ?`);
    binds.push(value);
  }

  if (input.patch.type !== undefined) set("type", input.patch.type);
  if (input.patch.content !== undefined) {
    set("content", input.patch.content);
    if (contentChanged && !input.keepOrigin) set("provenance", JSON.stringify(input.patch.provenance) ?? null);
  }
  if (input.patch.summary !== undefined) set("summary", input.patch.summary);
  if (input.patch.importance !== undefined) set("importance", input.patch.importance);
  if (input.patch.confidence !== undefined) set("confidence", input.patch.confidence);
  if (input.patch.status !== undefined) set("status", input.patch.status);
  if (input.patch.pinned !== undefined) set("pinned", input.patch.pinned ? 1 : 0);
  if (input.patch.tags !== undefined) set("tags", JSON.stringify(input.patch.tags));
  if (!input.keepOrigin && (input.patch.sourceMessageIds !== undefined || contentChanged)) set("source_message_ids", JSON.stringify(input.patch.sourceMessageIds ?? []));
  if (input.patch.expiresAt !== undefined) set("expires_at", input.patch.expiresAt);

  if (assignments.length === 0) {
    return getMemoryById(db, input);
  }

  set("updated_at", nowIso());

  const expected = input.expectedUpdatedAt;
  const written = await db
    .prepare(`UPDATE memories SET ${assignments.join(", ")} WHERE namespace = ? AND id = ?${expected === undefined ? "" : " AND updated_at = ?"}`)
    .bind(...binds, input.namespace, input.id, ...(expected === undefined ? [] : [expected]))
    .run();
  if (expected !== undefined && !written.meta.changes) {
    // 没改成，刚存的那一版不是谁改写出来的，拿掉。
    if (revisionId) await db.prepare("DELETE FROM memory_revisions WHERE id = ?").bind(revisionId).run();
    return null;
  }

  const updated = await getMemoryById(db, input);
  if (updated) {
    const inactive = updated.status === "deleted" || updated.status === "archived" || updated.status === "expired";
    if (inactive) {
      await deleteFtsRow(db, "memory_fts", "memory_id", updated.id);
    } else if (input.patch.content !== undefined || input.patch.summary !== undefined) {
      await upsertMemoryFts(db, {
        namespace: updated.namespace,
        memoryId: updated.id,
        content: `${updated.content}\n${updated.summary ?? ""}`
      });
    }
  }
  return updated;
}

export async function softDeleteMemory(
  db: D1Database,
  input: { namespace: string; id: string }
): Promise<MemoryRecord | null> {
  return updateMemory(db, {
    namespace: input.namespace,
    id: input.id,
    patch: {
      status: "deleted"
    }
  });
}

const D1_MAX_LIKE_PATTERN_BYTES = 50;

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function addSubstringClause(columns: string[], value: string, clauses: string[], binds: unknown[]): void {
  const pattern = `%${escapeLike(value)}%`;
  const useLike = new TextEncoder().encode(pattern).length <= D1_MAX_LIKE_PATTERN_BYTES;
  // D1 rejects long LIKE patterns. instr still matches the full literal substring.
  const conditions = columns.map((column) => useLike
    ? `${column} LIKE ? ESCAPE '\\'`
    : `instr(lower(${column}), lower(?)) > 0`);
  clauses.push(`(${conditions.join(" OR ")})`);
  binds.push(...columns.map(() => useLike ? pattern : value));
}

export async function searchMemoriesByText(
  db: D1Database,
  input: {
    namespace: string;
    query: string;
    types?: string[];
    limit: number;
    includeHistory?: boolean;
    tokens?: string[];
    now?: number;
  }
): Promise<Array<MemoryRecord & { score: number }>> {
  const query = input.query.trim().replace(/\s+/g, " ").slice(0, 500);
  const tokens = [...new Set((input.tokens ?? []).map((token) => token.trim()).filter((token) => token.length >= 2))].slice(0, 8);
  // LMC-5: default excludes superseded. includeHistory allows status/version_status=superseded
  // (vectors for superseded rows are deleted on supersede, so text path is the history fallback).
  let sql: string;
  if (input.includeHistory) {
    sql =
      `SELECT * FROM memories WHERE namespace = ? AND (status IN ('active', 'superseded') OR
        (status='archived' AND EXISTS (SELECT 1 FROM memory_lifecycle WHERE memory_id=memories.id
          AND review_reason IN ('valid_until_elapsed', '${MONTHLY_MERGE_REASON}')))) `;
  } else {
    sql =
      "SELECT * FROM memories WHERE namespace = ? AND status = 'active' AND (version_status IS NULL OR version_status != 'superseded')";
  }
  const binds: unknown[] = [input.namespace];
  if (!input.includeHistory && input.now !== undefined) {
    sql += ` AND NOT EXISTS (SELECT 1 FROM memory_lifecycle WHERE memory_id=memories.id
      AND julianday(valid_until) <= julianday(?))`;
    binds.push(new Date(input.now).toISOString());
  }

  const likeClauses: string[] = [];
  const likeBinds: unknown[] = [];
  if (query.length >= 2) {
    addSubstringClause(["content", "summary", "tags", "type"], query, likeClauses, likeBinds);
  }
  for (const token of tokens) {
    addSubstringClause(["content", "summary"], token, likeClauses, likeBinds);
  }
  const ftsIds = tokens.length > 0
    ? await searchFtsIds(db, "memory_fts", "memory_id", { namespace: input.namespace, tokens, limit: input.limit })
    : [];
  const typeClause = input.types && input.types.length > 0 ? ` AND type IN (${input.types.map(() => "?").join(", ")})` : "";
  const typeBinds = input.types && input.types.length > 0 ? input.types : [];
  const order = " ORDER BY pinned DESC, importance DESC, updated_at DESC LIMIT ?";
  const run = async (where: string, whereBinds: unknown[]) =>
    (await db.prepare(sql + where + typeClause + order).bind(...binds, ...whereBinds, ...typeBinds, input.limit).all<MemoryRecord>())
      .results ?? [];

  let records: MemoryRecord[];
  try {
    // D1 每条查询最多 100 个绑定参数。全文命中的 id 放得下就一条查询；放不下 (召回放宽候选池时)
    // 就把 LIKE 条件和 id 分批各查一次，合起来按同样的顺序取前 limit 条——结果和一条 OR 查询相同。
    const fixed = binds.length + typeBinds.length + 1;
    if (ftsIds.length === 0) {
      records = likeClauses.length > 0 ? await run(` AND (${likeClauses.join(" OR ")})`, likeBinds) : await run("", []);
    } else if (fixed + likeBinds.length + ftsIds.length <= D1_MAX_BOUND_PARAMETERS) {
      // SQL placeholders and bind values must stay in the same order.
      const like = likeClauses.length > 0 ? ` OR (${likeClauses.join(" OR ")})` : "";
      records = await run(` AND (id IN (${ftsIds.map(() => "?").join(", ")})${like})`, [...ftsIds, ...likeBinds]);
    } else {
      const parts: MemoryRecord[][] = [];
      if (likeClauses.length > 0) parts.push(await run(` AND (${likeClauses.join(" OR ")})`, likeBinds));
      const chunk = Math.max(1, D1_MAX_BOUND_PARAMETERS - fixed);
      for (let index = 0; index < ftsIds.length; index += chunk) {
        const ids = ftsIds.slice(index, index + chunk);
        parts.push(await run(` AND id IN (${ids.map(() => "?").join(", ")})`, ids));
      }
      const byId = new Map<string, MemoryRecord>();
      for (const row of parts.flat()) byId.set(row.id, row);
      records = [...byId.values()]
        .sort((a, b) =>
          Number(b.pinned ?? 0) - Number(a.pinned ?? 0) ||
          Number(b.importance ?? 0) - Number(a.importance ?? 0) ||
          String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? ""))
        )
        .slice(0, input.limit);
    }
  } catch (error) {
    console.error("text memory search failed", error);
    return [];
  }

  return records.map((record) => ({
    ...record,
    score: lexicalHitScore(`${record.content}\n${record.summary ?? ""}`, query, tokens)
  }));
}
