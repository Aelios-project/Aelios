import { invalidateKnownInputs } from "./revocation";
import type { MemoryProvenance } from "../../memory/provenance";
import { upsertMemoryEmbedding } from "../../memory/embedding";
import { deleteFtsRow, insertMemoryFts, upsertMemoryFts } from "../../memory/fts";
import { isWorldKnowledge, storedMemoryType, WORLD_FACT_TYPE } from "../../memory/canonicalTypes";
import type {
  Env,
  MemoryLifecycleRow,
  MemoryRecord,
  PerceptionCacheItem,
  PerceptionCacheRow
} from "../../types";
import { newId } from "../../utils/ids";
import { nowIso } from "../../utils/time";
import { insertMemoryRelation } from "./relations";
import type { CandidateApprovalWrite } from "./candidateReview";
import { compareValidityTimes, sameValidityTime } from "../../memory/validity";
import { saveMemoryRevision } from "./revisions";
import { SQLITE_BIND_BATCH_SIZE, uniqueStrings } from "./shared";

// 读取一条完整 MemoryRecord 用于向量同步。v2 写完 D1 后用它拿全字段。
async function fetchMemoryForSync(
  db: D1Database,
  input: { namespace: string; id: string }
): Promise<MemoryRecord | null> {
  const row = await db
    .prepare("SELECT * FROM memories WHERE namespace = ? AND id = ?")
    .bind(input.namespace, input.id)
    .first<MemoryRecord>();
  return row ?? null;
}

export interface MemoryTypeCount {
  type: string;
  count: number;
}

function isMissingTypeCountsError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:\s*memory_type_counts/i.test(message);
}

export async function countActiveMemoriesByType(
  db: D1Database,
  namespace: string
): Promise<MemoryTypeCount[]> {
  try {
    const result = await db
      .prepare(
        `SELECT type, active_count AS count
         FROM memory_type_counts
         WHERE namespace = ? AND active_count > 0
         ORDER BY type`
      )
      .bind(namespace)
      .all<MemoryTypeCount>();
    return result.results ?? [];
  } catch (error) {
    if (!isMissingTypeCountsError(error)) throw error;
    const fallback = await db
      .prepare(
        `SELECT type, COUNT(*) AS count
         FROM memories
         WHERE namespace = ? AND status = 'active'
         GROUP BY type
         ORDER BY type`
      )
      .bind(namespace)
      .all<MemoryTypeCount>();
    return fallback.results ?? [];
  }
}

export async function countActiveMemoriesTotal(
  db: D1Database,
  namespace: string
): Promise<number> {
  try {
    const row = await db
      .prepare("SELECT COALESCE(SUM(active_count), 0) AS count FROM memory_type_counts WHERE namespace = ?")
      .bind(namespace)
      .first<{ count: number }>();
    return Number(row?.count ?? 0);
  } catch (error) {
    if (!isMissingTypeCountsError(error)) throw error;
    const fallback = await db
      .prepare("SELECT COUNT(*) AS count FROM memories WHERE namespace = ? AND status = 'active'")
      .bind(namespace)
      .first<{ count: number }>();
    return Number(fallback?.count ?? 0);
  }
}

// L4 每区硬上限用：单个 type 当前 active 条数。
export async function countActiveMemoriesOfType(
  db: D1Database,
  input: { namespace: string; type: string }
): Promise<number> {
  try {
    const row = await db
      .prepare("SELECT active_count AS count FROM memory_type_counts WHERE namespace = ? AND type = ?")
      .bind(input.namespace, input.type)
      .first<{ count: number }>();
    return Number(row?.count ?? 0);
  } catch (error) {
    if (!isMissingTypeCountsError(error)) throw error;
    const fallback = await db
      .prepare("SELECT COUNT(*) AS count FROM memories WHERE namespace = ? AND status = 'active' AND type = ?")
      .bind(input.namespace, input.type)
      .first<{ count: number }>();
    return Number(fallback?.count ?? 0);
  }
}

// 抽取器判重用：库里已有的 fact_key 列表，防止同一件事被重复造 key。
// fact_key 存在 memory_lifecycle 侧车表，不在 memories 本体 (见文件头注释)，所以要 join。
// 导入时没带 key 的条目用内容哈希当 key (import:类型:哈希)，对模型没意义，还会按字母序挤掉真 key，不给。
export async function listActiveFactKeys(
  db: D1Database,
  input: { namespace: string; limit?: number }
): Promise<string[]> {
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 300), 1), 1000);
  const result = await db
    .prepare(
      `SELECT DISTINCT COALESCE(m.fact_key, lc.fact_key) AS fact_key
       FROM memories m
       LEFT JOIN memory_lifecycle lc ON lc.memory_id = m.id
       WHERE m.namespace = ? AND m.status = 'active'
         AND (m.version_status IS NULL OR m.version_status != 'superseded')
         AND COALESCE(m.fact_key, lc.fact_key) IS NOT NULL
         AND COALESCE(m.fact_key, lc.fact_key) != ''
         AND COALESCE(m.fact_key, lc.fact_key) NOT LIKE 'import:%'
       ORDER BY fact_key
       LIMIT ?`
    )
    .bind(input.namespace, limit)
    .all<{ fact_key: string }>();
  return (result.results ?? []).map((row) => row.fact_key);
}

// =====================================================================
// memories v2: fact_key upsert + supersede (侧车表版)
// v2 字段 (fact_key/supersedes_*/last_injected_at 等) 进 memory_lifecycle 侧车表，
// 不在 memories 本体加列 (ALTER ADD COLUMN 不幂等，会让 fork 部署炸)。
// memories 表只写 v1 列 + status；侧车表靠 memory_id 关联，PRIMARY KEY 一对一。
// =====================================================================

// =====================================================================
// LMC-5 E 轴署名 (0011)。
// authored_by / response_tendency 只许"亲手"来源写：mcp (旦九的手)、manual、api、remember_now。
// 蒸馏链 (dream/judge/extract/review/supersede 默认值等) 不能给记忆署名。人手动改写亲笔记忆时
// 署名和响应倾向沿用旧条，亲笔加成跟着走。自动整理不改手写记忆 (memory/rewriteGuard.ts 的 isHandWrittenMemory)：
// 撞上了就作废提议，不挂起等人批。
// =====================================================================

/** 亲手写的来源：mcp (remember / memory_upsert / memory_create)、manual (管理页新建)、api (客户端自填)、remember_now (「记住：…」原话)。 */
export const HAND_AUTHOR_SOURCE_LIST = ["mcp", "manual", "api", "remember_now"] as const;
const HAND_AUTHOR_SOURCES = new Set<string>(HAND_AUTHOR_SOURCE_LIST);

export function isHandAuthorSource(source: string | null | undefined): boolean {
  return typeof source === "string" && HAND_AUTHOR_SOURCES.has(source);
}

// 按来源裁剪 E 轴字段：非亲手来源写入时两列强制 null。
function eAxisFieldsForWrite(input: {
  source?: string | null;
  authoredBy?: string | null;
  responseTendency?: string | null;
}): { authoredBy: string | null; responseTendency: string | null } {
  if (!isHandAuthorSource(input.source)) return { authoredBy: null, responseTendency: null };
  return {
    authoredBy: input.authoredBy?.trim() || null,
    responseTendency: input.responseTendency?.trim() || null
  };
}

export interface MemoryV2Patch {
  type?: string;
  content?: string;
  summary?: string | null;
  importance?: number;
  confidence?: number;
  status?: string;
  pinned?: boolean;
  tags?: string[];
  source?: string | null;
  sourceMessageIds?: string[];
  expiresAt?: string | null;
  factKey?: string | null;
  validAsOf?: string | null;
}

// D1 limits each statement to 100 bound variables. Some batched queries bind
// an extra leading param (e.g. last_injected_at) on top of the id placeholders,
// so N ids bind N+1 variables. Keep the batch size under 99 to stay safe; 90
// leaves headroom for any future extra params.
// 批量查侧车行 (search.ts 合并 v2 字段用)。不存在的 memory_id 不返回。
// D1/SQLite has a hard variable limit; never put hundreds of ids into one IN (...).
export async function fetchMemoryLifecycleRows(
  db: D1Database,
  memoryIds: string[]
): Promise<MemoryLifecycleRow[]> {
  const ids = uniqueStrings(memoryIds);
  if (ids.length === 0) return [];

  const rows: MemoryLifecycleRow[] = [];
  for (let index = 0; index < ids.length; index += SQLITE_BIND_BATCH_SIZE) {
    const batch = ids.slice(index, index + SQLITE_BIND_BATCH_SIZE);
    const placeholders = batch.map(() => "?").join(", ");
    const result = await db
      .prepare(`SELECT * FROM memory_lifecycle WHERE memory_id IN (${placeholders})`)
      .bind(...batch)
      .all<MemoryLifecycleRow>();
    rows.push(...(result.results ?? []));
  }
  return rows;
}

// 按 fact_key upsert：同 namespace + fact_key 已有 active 就更新，否则新增。
// fact_key 语义：侧车表只有普通索引；应用层先查 active memories 对应的侧车行再写。
// status 在 memories 表，跨表 partial unique SQLite 做不到，并发窗口靠 D1 单写缩小。
// 同时写 D1 (本体) 和 Vectorize (检索镜像)，设 vector_id，否则 recall 召不到。
export interface NewMemoryVersion {
    namespace: string;
    factKey?: string | null;
    content: string;
    type?: string;
    importance?: number;
    confidence?: number;
    tags?: string[];
    source?: string | null;
    provenance?: MemoryProvenance;
    sourceMessageIds?: string[];
    validAsOf?: string | null;
    /** 事实不再成立的时间 (不含)。空 = 没人说过。 */
    validUntil?: string | null;
    authoredBy?: string | null;
    responseTendency?: string | null;
    // 只在新建时用：导入的条目带着原来的日期和置顶。改写已有条目时不动这两样。
    createdAt?: string | null;
    pinned?: boolean;
    /** type=world_fact 时存成世界知识，不收进 8 类 (storedMemoryType)。 */
    allowWorldFact?: boolean;
}

export async function upsertMemoryByFactKey(
  env: Env,
  input: NewMemoryVersion & { factKey: string }
): Promise<{ id: string; created: boolean }> {
  const db = env.DB;
  const now = nowIso();
  const handSource = isHandAuthorSource(input.source);
  const eAxis = eAxisFieldsForWrite(input);

  // 先查同 fact_key 的 current active memory：本体 fact_key 优先，侧车兜底。
  // version_status=superseded 不参与 upsert 命中（LMC-5）。
  const existing = await db
    .prepare(
      `SELECT m.id, m.type, m.authored_by, m.response_tendency, lc.valid_as_of, lc.valid_until FROM memories m
       LEFT JOIN memory_lifecycle lc ON lc.memory_id = m.id
       WHERE m.namespace = ? AND m.status = 'active'
         AND (m.version_status IS NULL OR m.version_status IN ('current', 'under_review'))
         AND (m.fact_key = ? OR (m.fact_key IS NULL AND lc.fact_key = ?))
       ORDER BY m.updated_at DESC
       LIMIT 1`
    )
    .bind(input.namespace, input.factKey, input.factKey)
    .first<{
      id: string;
      type: string | null;
      authored_by: string | null;
      response_tendency: string | null;
      valid_as_of: string | null;
      valid_until: string | null;
    }>();

  if (existing) {
    // 有效期：这次没说的那一头沿用原来的；新起点落在原来的终点之后，原来的终点就不再适用。
    const nextValidAsOf = input.validAsOf ?? existing.valid_as_of ?? null;
    let nextValidUntil = input.validUntil ?? existing.valid_until ?? null;
    // 按时刻比，不按字符串：旧终点 "2026-06-01T00:00:00Z" 和新起点 "2026-06-01" 是同一刻。
    if (!input.validUntil && input.validAsOf && nextValidUntil && compareValidityTimes(nextValidUntil, input.validAsOf) <= 0) {
      nextValidUntil = null;
    }
    const keepsEnd = sameValidityTime(nextValidUntil, existing.valid_until);
    const windowChanged = !sameValidityTime(nextValidAsOf, existing.valid_as_of) || !keepsEnd;
    // 原地改写之前先把旧的一版存下来：正文和有效期都没变就不存。
    await saveMemoryRevision(db, {
      namespace: input.namespace,
      memoryId: existing.id,
      nextContent: input.content,
      force: windowChanged,
      replacedBy: input.source ?? null,
      reason: "fact_key_upsert"
    });
    // 更新 memories 本体 (v1 列 + LMC-5 fact_key/version_status)。
    // E 轴两列只在亲手来源时更新；不传就继承已有值 (亲手改内容不该抹掉旧署名)，
    // 与 supersede 的继承原则一致。蒸馏链改写时不碰它们 (亲笔的沿用署名，无主的保持 null)。
    await db
      .prepare(
        `UPDATE memories SET content = ?, type = ?, importance = ?, confidence = ?,
          tags = ?, source = ?, provenance = ?, source_message_ids = ?, updated_at = ?,
          fact_key = ?, version_status = COALESCE(version_status, 'current')${
            handSource ? ", authored_by = ?, response_tendency = ?" : ""
          }
         WHERE id = ?`
      )
      .bind(
        input.content,
        // 原地改写一条世界知识还是世界知识：memory_upsert、REST 总会带一个 type (默认 fact)，分不出是不是想改类型。
        isWorldKnowledge(existing) ? WORLD_FACT_TYPE : storedMemoryType(input.type, "fact", input.allowWorldFact),
        input.importance ?? 0.6,
        input.confidence ?? 0.8,
        JSON.stringify(input.tags ?? []),
        input.source ?? null,
        JSON.stringify(input.provenance) ?? null,
        JSON.stringify(input.sourceMessageIds ?? []),
        now,
        input.factKey,
        ...(handSource
          ? [
              eAxis.authoredBy ?? existing.authored_by,
              eAxis.responseTendency ?? existing.response_tendency
            ]
          : []),
        existing.id
      )
      .run();
    // 更新侧车表 v2 字段
    await db
      .prepare(
        `UPDATE memory_lifecycle SET fact_key = ?, valid_as_of = ?, valid_until = ?,
           valid_until_closed_by = CASE WHEN ? THEN valid_until_closed_by ELSE NULL END,
           last_seen_at = ?, seen_count = seen_count + 1
         WHERE memory_id = ?`
      )
      .bind(input.factKey, nextValidAsOf, nextValidUntil, keepsEnd ? 1 : 0, now, existing.id)
      .run();
    await syncMemoryVector(env, { namespace: input.namespace, id: existing.id });
    await upsertMemoryFts(env.DB, { namespace: input.namespace, memoryId: existing.id, content: input.content });
    return { id: existing.id, created: false };
  }

  return { id: await insertMemoryVersion(env, input), created: true };
}

export async function insertMemoryVersion(
  env: Env,
  input: NewMemoryVersion,
  guards: D1PreparedStatement[] = [],
  approval?: CandidateApprovalWrite
): Promise<string> {
  const db = env.DB;
  const now = nowIso();
  const eAxis = eAxisFieldsForWrite(input);
  const id = newId("mem");
  const vectorId = `mem_${id}`;
  const insert = db
    .prepare(
      `INSERT INTO memories (
        id, namespace, type, content, importance, confidence, status, pinned,
        tags, source, source_message_ids, vector_id, created_at, updated_at, expires_at,
        fact_key, version_status, superseded_by, authored_by, response_tendency, provenance
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, null, ?, 'current', null, ?, ?, ?)`
    )
    .bind(
      id,
      input.namespace,
      storedMemoryType(input.type, "fact", input.allowWorldFact),
      input.content,
      input.importance ?? 0.6,
      input.confidence ?? 0.8,
      input.pinned ? 1 : 0,
      JSON.stringify(input.tags ?? []),
      input.source ?? null,
      JSON.stringify(input.sourceMessageIds ?? []),
      vectorId,
      input.createdAt || now,
      now,
      input.factKey ?? null,
      eAxis.authoredBy,
      eAxis.responseTendency, JSON.stringify(input.provenance) ?? null
    );

  const lifecycle = db
    .prepare(
      `INSERT INTO memory_lifecycle (
        memory_id, namespace, fact_key, valid_as_of, valid_until, last_seen_at, seen_count, last_injected_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL)`
    )
    .bind(id, input.namespace, input.factKey ?? null, input.validAsOf ?? null, input.validUntil ?? null, now);

  await db.batch([...guards, ...(approval ? [approval.guard] : []), insert, lifecycle,
    ...(approval ? [approval.complete(id)] : [])]);
  await syncMemoryVector(env, { namespace: input.namespace, id });
  await insertMemoryFts(env.DB, { namespace: input.namespace, memoryId: id, content: input.content });
  return id;
}

export interface ActiveFactKeyMemory {
  id: string;
  namespace: string;
  type: string;
  content: string;
  fact_key: string | null;
}

export async function resolveMemoryFactKey(
  env: Env,
  id: string,
  namespace?: string
): Promise<string | null> {
  const row = await env.DB
    .prepare(
      "SELECT m.fact_key, m.namespace, m.status, m.version_status FROM memories m WHERE m.id = ?"
    )
    .bind(id)
    .first<{
      fact_key: string | null;
      namespace: string;
      status: string;
      version_status: string | null;
    }>();
  if (!row) return null;
  if (namespace && row.namespace !== namespace) return null;
  if (row.status !== "active" || row.version_status === "superseded") return null;
  if (row.fact_key) return row.fact_key;
  const lifecycle = await env.DB
    .prepare("SELECT fact_key FROM memory_lifecycle WHERE memory_id = ?")
    .bind(id)
    .first<{ fact_key: string | null }>();
  return lifecycle?.fact_key ?? null;
}

export async function getActiveMemoryByFactKey(
  db: D1Database,
  input: { namespace: string; factKey: string }
): Promise<ActiveFactKeyMemory | null> {
  const row = await db
    .prepare(
      `SELECT m.id, m.namespace, m.type, m.content, COALESCE(m.fact_key, lc.fact_key) AS fact_key
       FROM memories m
       LEFT JOIN memory_lifecycle lc ON lc.memory_id = m.id
       WHERE m.namespace = ? AND m.status = 'active'
         AND (m.version_status IS NULL OR m.version_status IN ('current', 'under_review'))
         AND (m.fact_key = ? OR (m.fact_key IS NULL AND lc.fact_key = ?))
       ORDER BY m.updated_at DESC
       LIMIT 1`
    )
    .bind(input.namespace, input.factKey, input.factKey)
    .first<ActiveFactKeyMemory>();
  return row ?? null;
}

export async function markMemorySeen(
  db: D1Database,
  input: { namespace: string; id: string }
): Promise<void> {
  const seenAt = nowIso();
  const ensureLifecycle = db
    .prepare(
      `INSERT OR IGNORE INTO memory_lifecycle (memory_id, namespace, seen_count, last_seen_at)
       VALUES (?, ?, 0, ?)`
    )
    .bind(input.id, input.namespace, seenAt);
  const markSeen = db
    .prepare(
      `UPDATE memory_lifecycle
       SET last_seen_at = ?, seen_count = seen_count + 1
       WHERE memory_id = ? AND namespace = ?`
    )
    .bind(seenAt, input.id, input.namespace);
  await db.batch([ensureLifecycle, markSeen]);
}

// 同步一条 memory 到 Vectorize。读 D1 全字段后 upsert embedding。
// 失败不抛错——D1 是本体，向量是镜像；向量失败不该阻断 D1 写入。
async function syncMemoryVector(
  env: Env,
  input: { namespace: string; id: string }
): Promise<void> {
  try {
    const record = await fetchMemoryForSync(env.DB, input);
    if (record?.status === "active") {
      await upsertMemoryEmbedding(env, record);
    } else if (record?.vector_id) {
      await env.VECTORIZE?.deleteByIds([record.vector_id]);
    }
  } catch (error) {
    console.error("v2 vector sync failed", { id: input.id, error });
  }
}

// supersede: 把 oldId 标 superseded，新条目进 active。
// LMC-5 Z 轴: 旧条 status='superseded' + version_status='superseded' + superseded_by=新 id；
// 新条继承 fact_key (newFactKey 优先，否则沿用旧条)，version_status='current'。旧条不删。
// 侧车表仍写 supersedes_id / superseded_by_id / review_reason (兼容既有链查询)。
// 同时同步 Vectorize：新条目 upsert，旧条目下架 (向量库只索引 active)。
export async function supersedeMemory(
  env: Env,
  input: {
    namespace: string;
    oldId: string;
    expectedVersion?: { updatedAt: string; content: string; validAsOf: string | null; validUntil: string | null };
    newContent: string;
    newType?: string;
    newFactKey?: string | null;
    validAsOf?: string | null;
    /** 新版本不再成立的时间 (不含)。 */
    validUntil?: string | null;
    closePreviousValidity?: boolean;
    reason?: string | null;
    importance?: number;
    confidence?: number;
    tags?: string[];
    source?: string | null;
    provenance?: MemoryProvenance;
    sourceMessageIds?: string[];
    authoredBy?: string | null;
    responseTendency?: string | null;
    /** 新条的 created_at；不给就是现在 (导入的候选批准时给原来那天)。 */
    createdAt?: string | null;
    /** newType=world_fact 时存成世界知识，不收进 8 类 (storedMemoryType)。 */
    allowWorldFact?: boolean;
  },
  approval?: CandidateApprovalWrite
): Promise<{ oldStatus: string; newId: string }> {
  const db = env.DB;
  const now = nowIso();
  // 注意：supersede 的 source 默认值是 "supersede" (非亲手)，
  // 亲手 supersede 必须显式传 source:"mcp"/"manual"/"api" 才能带 E 轴字段。
  const effectiveSource = input.source ?? "supersede";
  const eAxis = eAxisFieldsForWrite({
    source: effectiveSource,
    authoredBy: input.authoredBy,
    responseTendency: input.responseTendency
  });
  const old = await db
    .prepare(
      "SELECT id, status, vector_id, fact_key, type, tags, pinned, authored_by, response_tendency FROM memories WHERE namespace = ? AND id = ?"
    )
    .bind(input.namespace, input.oldId)
    .first<{
      id: string;
      status: string;
      vector_id: string | null;
      fact_key: string | null;
      type: string;
      tags: string | null;
      pinned: number;
      authored_by: string | null;
      response_tendency: string | null;
    }>();

  const nextId = newId("mem");
  const nextVectorId = `mem_${nextId}`;

  // 继承 fact_key：显式 newFactKey > 旧条本体 > 侧车
  let inheritedFactKey = input.newFactKey ?? null;
  if (inheritedFactKey === null || inheritedFactKey === undefined) {
    if (old?.fact_key) {
      inheritedFactKey = old.fact_key;
    } else if (old) {
      const lc = await db
        .prepare("SELECT fact_key FROM memory_lifecycle WHERE memory_id = ?")
        .bind(old.id)
        .first<{ fact_key: string | null }>();
      inheritedFactKey = lc?.fact_key ?? null;
    }
  }
  const newFactKey = inheritedFactKey;
  // Version succession alone is not evidence. Digest updates supply their cited target at extraction.
  const provenance = input.provenance;

  // A rejected candidate or a concurrent forget must roll back the entire transition.
  const statements: D1PreparedStatement[] = approval ? [approval.guard, ...(approval.checks ?? [])] : [];
  if (input.expectedVersion) {
    statements.push(db.prepare(`SELECT CASE WHEN EXISTS (
      SELECT 1 FROM memories m LEFT JOIN memory_lifecycle lc ON lc.memory_id=m.id
      WHERE m.namespace=? AND m.id=? AND m.status='active'
        AND COALESCE(m.version_status,'current') != 'superseded' AND m.updated_at=? AND m.content=?
        AND lc.valid_as_of IS ? AND lc.valid_until IS ?
    ) THEN 1 ELSE json('memory version changed') END`)
      .bind(input.namespace, input.oldId, input.expectedVersion.updatedAt, input.expectedVersion.content,
        input.expectedVersion.validAsOf, input.expectedVersion.validUntil));
  }
  if (old) {
    statements.push(
      db.prepare(`UPDATE memories SET status = 'superseded', version_status = 'superseded', superseded_by = ?, updated_at = ?
        WHERE id = ? AND namespace = ?`).bind(nextId, now, old.id, input.namespace),
      db.prepare("INSERT OR IGNORE INTO memory_lifecycle (memory_id, namespace, seen_count) VALUES (?, ?, 0)")
        .bind(old.id, input.namespace),
      db.prepare("UPDATE memory_lifecycle SET superseded_by_id = ?, review_reason = ? WHERE memory_id = ?")
        .bind(nextId, input.reason ?? null, old.id),
      // 新版本说了从哪天起成立，旧版本就到那天为止 (旧版本自己写过结束时间就不动)。
      ...(input.validAsOf && input.closePreviousValidity !== false
        ? [db.prepare("UPDATE memory_lifecycle SET valid_until = ?, valid_until_closed_by = ? WHERE memory_id = ? AND valid_until IS NULL")
            .bind(input.validAsOf, nextId, old.id)]
        : [])
    );
  }
  statements.push(
    db.prepare(`INSERT INTO memories (
      id, namespace, type, content, importance, confidence, status, pinned,
      tags, source, source_message_ids, vector_id, created_at, updated_at, expires_at,
      fact_key, version_status, superseded_by, authored_by, response_tendency, provenance
    ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, null, ?, 'current', null, ?, ?, ?)`)
      .bind(nextId, input.namespace,
        storedMemoryType(input.newType ?? old?.type, "fact", input.allowWorldFact || (input.newType == null && Boolean(old && isWorldKnowledge(old)))),
        input.newContent, input.importance ?? 0.6, input.confidence ?? 0.8, old?.pinned ?? 0,
        input.tags === undefined ? old?.tags ?? "[]" : JSON.stringify(input.tags),
        effectiveSource, JSON.stringify(input.sourceMessageIds ?? []), nextVectorId, input.createdAt || now, now,
        newFactKey, eAxis.authoredBy ?? old?.authored_by ?? null, eAxis.responseTendency ?? old?.response_tendency ?? null,
        JSON.stringify(provenance) ?? null),
    db.prepare(`INSERT INTO memory_lifecycle (
      memory_id, namespace, fact_key, supersedes_id, review_reason, valid_as_of, valid_until, last_seen_at, seen_count, last_injected_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)`)
      .bind(nextId, input.namespace, newFactKey, old?.id ?? null, input.reason ?? null, input.validAsOf ?? null,
        input.validUntil ?? null, now)
  );
  if (approval) statements.push(...(approval.effects ?? []), approval.complete(nextId));
  await db.batch(statements);
  // 3. 同步向量：新条目 upsert，旧条目下架
  await syncMemoryVector(env, { namespace: input.namespace, id: nextId });
  await insertMemoryFts(env.DB, { namespace: input.namespace, memoryId: nextId, content: input.newContent });
  if (!old) return { oldStatus: "missing", newId: nextId };
  await deleteFtsRow(db, "memory_fts", "memory_id", old.id);
  if (old.vector_id) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await env.VECTORIZE?.deleteByIds([old.vector_id]);
        break;
      } catch (error) {
        if (attempt === 0) continue;
        console.error("v2 vector delete (supersede old) failed", { id: old.id, error });
      }
    }
  }

  // 4. 可选：建 supersedes 边 (Y 轴，幂等)
  try {
    await insertMemoryRelation(db, {
      srcId: nextId,
      dstId: old.id,
      relType: "supersedes",
      weight: 1.0,
      createdBy: "manual"
    });
  } catch (error) {
    console.warn("v2 supersede relation edge insert failed", { oldId: old.id, newId: nextId, error });
  }

  return { oldStatus: old.status, newId: nextId };
}

// LMC-5 Z 轴: 把一对 current 事实标 under_review（不 supersede、不改 status=active）。
export async function markMemoriesUnderReview(
  db: D1Database,
  input: { namespace: string; ids: string[]; reason?: string | null }
): Promise<number> {
  const ids = uniqueStrings(input.ids);
  if (ids.length === 0) return 0;
  const now = nowIso();
  let changed = 0;
  for (const id of ids) {
    const r = await db
      .prepare(
        `UPDATE memories
         SET version_status = 'under_review', updated_at = ?
         WHERE namespace = ? AND id = ?
           AND status = 'active'
           AND (version_status IS NULL OR version_status = 'current' OR version_status = 'under_review')`
      )
      .bind(now, input.namespace, id)
      .run();
    if ((r.meta?.changes ?? 0) > 0) changed += 1;
    if (input.reason) {
      await db
        .prepare(
          "INSERT OR IGNORE INTO memory_lifecycle (memory_id, namespace, seen_count) VALUES (?, ?, 0)"
        )
        .bind(id, input.namespace)
        .run();
      await db
        .prepare(
          "UPDATE memory_lifecycle SET review_reason = ? WHERE memory_id = ? AND namespace = ?"
        )
        .bind(input.reason, id, input.namespace)
        .run();
    }
  }
  return changed;
}

// archive: 软下架，status='archived'，不动 supersede 链。
// 同时从 Vectorize 下架 (向量库只索引 active)。
export async function archiveMemory(
  env: Env,
  input: { namespace: string; id: string; dismissCandidates?: boolean },
  approval?: CandidateApprovalWrite
): Promise<boolean> {
  const db = env.DB;
  const now = nowIso();
  const existing = await db
    .prepare("SELECT id, vector_id FROM memories WHERE namespace = ? AND id = ?")
    .bind(input.namespace, input.id)
    .first<{ id: string; vector_id: string | null }>();
  if (!existing) return false;

  const changes = [
    ...(approval ? [approval.guard] : []),
    db.prepare("UPDATE memories SET status = 'archived', updated_at = ? WHERE namespace = ? AND id = ?")
      .bind(now, input.namespace, input.id)
  ];
  if (input.dismissCandidates) {
    changes.push(db.prepare(`UPDATE memory_candidates SET status='discarded', decision_note='target_archived', updated_at=?
      WHERE namespace=? AND target_memory_id=? AND status='pending'`).bind(now, input.namespace, input.id));
  }
  if (approval) changes.push(approval.complete(input.id));
  await db.batch(changes);
  await deleteFtsRow(db, "memory_fts", "memory_id", input.id);

  if (existing.vector_id) {
    try {
      await env.VECTORIZE?.deleteByIds([existing.vector_id]);
    } catch (error) {
      console.error("v2 vector delete (archive) failed", { id: input.id, error });
    }
  }
  return true;
}

// 能不能把一条记忆放回 active：状态得对得上 (归档的；或被 supersededBy 顶掉的旧版本)，
// 而且同一 fact_key 下没有别的现行版本，否则放回来就是两条重复的现行事实。
export async function checkMemoryRestorable(
  db: D1Database,
  input: { namespace: string; id: string; supersededBy?: string }
): Promise<{ content: string } | null> {
  const row = await db
    .prepare(
      `SELECT m.status, m.content, m.superseded_by, COALESCE(m.fact_key, lc.fact_key) AS fact_key
       FROM memories m
       LEFT JOIN memory_lifecycle lc ON lc.memory_id = m.id
       WHERE m.namespace = ? AND m.id = ?`
    )
    .bind(input.namespace, input.id)
    .first<{ status: string; content: string; superseded_by: string | null; fact_key: string | null }>();
  if (!row) return null;
  const stateOk = input.supersededBy
    ? row.status === "superseded" && row.superseded_by === input.supersededBy
    : row.status === "archived";
  if (!stateOk) return null;
  if (row.fact_key) {
    const other = await db
      .prepare(
        `SELECT m.id FROM memories m
         LEFT JOIN memory_lifecycle lc ON lc.memory_id = m.id
         WHERE m.namespace = ? AND m.status = 'active'
           AND (m.version_status IS NULL OR m.version_status IN ('current', 'under_review'))
           AND (m.fact_key = ? OR (m.fact_key IS NULL AND lc.fact_key = ?))
           AND m.id != ? AND m.id != ?
         LIMIT 1`
      )
      .bind(input.namespace, row.fact_key, row.fact_key, input.id, input.supersededBy ?? input.id)
      .first<{ id: string }>();
    if (other) return null;
  }
  return { content: row.content };
}

// restore: 把记忆放回 active (条件见 checkMemoryRestorable)，再补回向量和全文索引。
// 对不上就不动，返回 false。
export async function restoreMemory(
  env: Env,
  input: { namespace: string; id: string; supersededBy?: string }
): Promise<boolean> {
  const db = env.DB;
  const restorable = await checkMemoryRestorable(db, input);
  if (!restorable) return false;

  await db
    .prepare(
      `UPDATE memories
       SET status = 'active',
           version_status = CASE WHEN version_status = 'superseded' THEN 'current' ELSE version_status END,
           superseded_by = NULL, updated_at = ?
       WHERE namespace = ? AND id = ?`
    )
    .bind(nowIso(), input.namespace, input.id)
    .run();
  if (input.supersededBy) {
    await db
      .prepare(
        // 替换时自动补上的结束日期跟着撤回一起去掉；旧版本自己写过的结束日期不动。
        `UPDATE memory_lifecycle SET superseded_by_id = NULL,
           valid_until = CASE WHEN valid_until_closed_by = ? THEN NULL ELSE valid_until END,
           valid_until_closed_by = CASE WHEN valid_until_closed_by = ? THEN NULL ELSE valid_until_closed_by END
         WHERE memory_id = ?`
      )
      .bind(input.supersededBy, input.supersededBy, input.id)
      .run();
  }
  await syncMemoryVector(env, { namespace: input.namespace, id: input.id });
  await upsertMemoryFts(env.DB, { namespace: input.namespace, memoryId: input.id, content: restorable.content });
  return true;
}

// hard delete: D1 (本体+侧车) + 向量都删。memory_delete 在 v2 开时用。
export async function deleteMemoryV2(
  env: Env,
  input: { namespace: string; id: string }
): Promise<boolean> {
  return Boolean(await deleteMemoryWithReport(env, input));
}

export async function deleteMemoryWithReport(env: Env, input: { namespace: string; id: string }) {
  const db = env.DB;
  const report = await invalidateKnownInputs(env, input, "memory");
  if (!report) return null;
  await db.batch([
    db.prepare("DELETE FROM memory_revisions WHERE namespace=? AND memory_id=?").bind(input.namespace, input.id),
    db.prepare("DELETE FROM memory_lifecycle WHERE namespace=? AND memory_id=?").bind(input.namespace, input.id),
    db.prepare("DELETE FROM memories WHERE namespace=? AND id=?").bind(input.namespace, input.id)
  ]);
  return report;
}

// =====================================================================
// memories v2: 闸三 last_injected_at 降权记账 (写侧车表)
// =====================================================================

export async function markMemoriesInjected(
  db: D1Database,
  input: { namespace: string; ids: string[]; turnId: string }
): Promise<void> {
  const ids = uniqueStrings(input.ids);
  if (ids.length === 0) return;
  const injectedAt = nowIso();
  for (let index = 0; index < ids.length; index += SQLITE_BIND_BATCH_SIZE) {
    const batch = ids.slice(index, index + SQLITE_BIND_BATCH_SIZE);
    await db.prepare(`INSERT INTO memory_injection_receipts (memory_id, turn_id, injected_at)
      SELECT id, ?, ? FROM memories WHERE namespace=? AND id IN (${batch.map(() => "?").join(", ")})
      ON CONFLICT(memory_id, turn_id) DO NOTHING`)
      .bind(input.turnId, injectedAt, input.namespace, ...batch).run();
  }
}

export async function listActiveMemories(
  db: D1Database,
  input: { namespace: string; type?: string; limit: number }
): Promise<Array<{ id: string; content: string; type: string; fact_key: string | null; importance: number; last_injected_at: string | null }>> {
  const limit = Math.min(Math.max(Math.floor(input.limit), 1), 200);
  let sql = `SELECT m.id, m.content, m.type, COALESCE(m.fact_key, lc.fact_key) AS fact_key, m.importance, lc.last_injected_at
             FROM memories m
             LEFT JOIN memory_lifecycle lc ON lc.memory_id = m.id
             WHERE m.namespace = ? AND m.status = 'active'
               AND (m.version_status IS NULL OR m.version_status != 'superseded')`;
  const binds: unknown[] = [input.namespace];
  if (input.type) {
    sql += " AND m.type = ?";
    binds.push(input.type);
  }
  sql += " ORDER BY m.pinned DESC, m.importance DESC, m.updated_at DESC LIMIT ?";
  binds.push(limit);
  const result = await db.prepare(sql).bind(...binds).all();
  return (result.results ?? []) as Array<{ id: string; content: string; type: string; fact_key: string | null; importance: number; last_injected_at: string | null }>;
}

export async function listMemoriesUpdatedInRange(
  db: D1Database,
  input: { namespace: string; startIso: string; endIso: string; limit?: number }
): Promise<Array<{ id: string; content: string; type: string; vector_id: string | null; fact_key: string | null }>> {
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 200), 1), 500);
  const result = await db
    .prepare(
      `SELECT id, content, type, vector_id, fact_key
       FROM memories
       WHERE namespace = ?
         AND status = 'active'
         AND (version_status IS NULL OR version_status != 'superseded')
         AND updated_at >= ? AND updated_at < ?
       ORDER BY updated_at DESC
       LIMIT ?`
    )
    .bind(input.namespace, input.startIso, input.endIso, limit)
    .all<{ id: string; content: string; type: string; vector_id: string | null; fact_key: string | null }>();
  return result.results ?? [];
}

// 梦境收成 (dream harvest)：当天夜里新写入的记忆，不看 status——
// 当夜出生又被替代的也算新生，状态交给前端展示。
// 直接导入的记忆 (source=import) 带着原来的日期，不是那晚整理出来的，不算进收成。
export async function listMemoriesCreatedInRange(
  db: D1Database,
  input: { namespace: string; startIso: string; endIso: string; limit?: number }
): Promise<Array<{ id: string; type: string; content: string; importance: number; status: string; created_at: string }>> {
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 200), 1), 500);
  const result = await db
    .prepare(
      `SELECT id, type, content, importance, status, created_at
       FROM memories
       WHERE namespace = ?
         AND NOT EXISTS (SELECT 1 FROM memory_revocations r WHERE r.namespace=memories.namespace AND r.ref='memory:' || memories.id)
         AND created_at >= ? AND created_at < ?
         AND (source IS NULL OR source != 'import')
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .bind(input.namespace, input.startIso, input.endIso, limit)
    .all<{ id: string; type: string; content: string; importance: number; status: string; created_at: string }>();
  return result.results ?? [];
}

// 梦境收成：当天转入沉眠的记忆 (superseded / archived)，superseded_by 指出被谁接替。
export async function listMemoriesGoneDormantInRange(
  db: D1Database,
  input: { namespace: string; startIso: string; endIso: string; limit?: number }
): Promise<Array<{ id: string; type: string; content: string; importance: number; status: string; superseded_by: string | null; updated_at: string }>> {
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 200), 1), 500);
  const result = await db
    .prepare(
      `SELECT id, type, content, importance, status, superseded_by, updated_at
       FROM memories
       WHERE namespace = ?
         AND NOT EXISTS (SELECT 1 FROM memory_revocations r WHERE r.namespace=memories.namespace AND r.ref='memory:' || memories.id)
         AND status IN ('superseded', 'archived')
         AND updated_at >= ? AND updated_at < ?
       ORDER BY updated_at DESC
       LIMIT ?`
    )
    .bind(input.namespace, input.startIso, input.endIso, limit)
    .all<{ id: string; type: string; content: string; importance: number; status: string; superseded_by: string | null; updated_at: string }>();
  return result.results ?? [];
}

// 同 fact_key 的 current/active 多版本对 (z_audit 用)
export async function listDuplicateFactKeyGroups(
  db: D1Database,
  input: { namespace: string; limit?: number }
): Promise<Array<{ fact_key: string; ids: string[] }>> {
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 50), 1), 200);
  // 优先 memories.fact_key，并入 lifecycle 兜底
  const result = await db
    .prepare(
      `SELECT COALESCE(m.fact_key, lc.fact_key) AS fact_key, m.id AS id
       FROM memories m
       LEFT JOIN memory_lifecycle lc ON lc.memory_id = m.id
       WHERE m.namespace = ?
         AND m.status = 'active'
         AND (m.version_status IS NULL OR m.version_status IN ('current', 'under_review'))
         AND COALESCE(m.fact_key, lc.fact_key) IS NOT NULL
         AND COALESCE(m.fact_key, lc.fact_key) != ''
       ORDER BY fact_key, m.updated_at DESC`
    )
    .bind(input.namespace)
    .all<{ fact_key: string; id: string }>();

  const groups = new Map<string, string[]>();
  for (const row of result.results ?? []) {
    const list = groups.get(row.fact_key) ?? [];
    list.push(row.id);
    groups.set(row.fact_key, list);
  }
  return [...groups.entries()]
    .filter(([, ids]) => ids.length >= 2)
    .slice(0, limit)
    .map(([fact_key, ids]) => ({ fact_key, ids }));
}

// =====================================================================
// LMC-5 spontaneous: perception_cache
// =====================================================================

export async function upsertPerceptionCache(
  db: D1Database,
  input: { namespace: string; date: string; items: PerceptionCacheItem[] }
): Promise<PerceptionCacheRow> {
  const now = nowIso();
  const itemsJson = JSON.stringify(input.items.slice(0, 2));
  await db
    .prepare(
      `INSERT INTO perception_cache (namespace, date, items, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(namespace, date) DO UPDATE SET
         items = excluded.items,
         created_at = excluded.created_at`
    )
    .bind(input.namespace, input.date, itemsJson, now)
    .run();
  return { namespace: input.namespace, date: input.date, items: itemsJson, created_at: now };
}

export async function getPerceptionCache(
  db: D1Database,
  input: { namespace: string; date: string }
): Promise<PerceptionCacheRow | null> {
  const row = await db
    .prepare("SELECT namespace, date, items, created_at FROM perception_cache WHERE namespace = ? AND date = ?")
    .bind(input.namespace, input.date)
    .first<PerceptionCacheRow>();
  return row ?? null;
}

export function parsePerceptionItems(row: PerceptionCacheRow | null): PerceptionCacheItem[] {
  if (!row?.items) return [];
  try {
    const parsed = JSON.parse(row.items) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .flatMap((item): PerceptionCacheItem[] => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return [];
        const rec = item as Record<string, unknown>;
        const id = typeof rec.id === "string" ? rec.id : "";
        const content = typeof rec.content === "string" ? rec.content : "";
        if (!id || !content) return [];
        const importance =
          typeof rec.importance === "number" && Number.isFinite(rec.importance) ? rec.importance : 0.5;
        return [{ id, content, importance }];
      })
      .slice(0, 2);
  } catch {
    return [];
  }
}

// perception picker 候选：importance 高 + 近 7 天未召回 + active/current
export async function listPerceptionCandidates(
  db: D1Database,
  input: {
    namespace: string;
    minImportance?: number;
    notRecalledSinceIso: string;
    excludeIds?: string[];
    limit?: number;
  }
): Promise<Array<{ id: string; content: string; importance: number; last_recalled_at: string | null }>> {
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 20), 1), 100);
  const minImportance = input.minImportance ?? 0.7;
  const result = await db
    .prepare(
      `SELECT id, content, importance, last_recalled_at
       FROM memories
       WHERE namespace = ?
         AND status = 'active'
         AND (version_status IS NULL OR version_status IN ('current', 'under_review'))
         AND importance >= ?
         AND (last_recalled_at IS NULL OR last_recalled_at < ?)
       ORDER BY importance DESC, updated_at DESC
       LIMIT ?`
    )
    .bind(input.namespace, minImportance, input.notRecalledSinceIso, limit)
    .all<{ id: string; content: string; importance: number; last_recalled_at: string | null }>();

  const exclude = new Set(input.excludeIds ?? []);
  return (result.results ?? []).filter((row) => !exclude.has(row.id));
}
