import { newId } from "../../utils/ids";
import { nowIso } from "../../utils/time";
import { SQLITE_BIND_BATCH_SIZE, uniqueStrings } from "./shared";

// =====================================================================
// L3 珍贵记录 precious (打标，含上下文，豁免去重/衰减/删)
// =====================================================================

export interface PreciousRow {
  id: string;
  namespace: string;
  content: string;
  context_message_ids: string | null;
  source: string;
  pinned: number;
  created_at: string;
  last_injected_at: string | null;
  /** The caller's key for it (client_key), if it gave one. */
  client_key?: string | null;
}

export interface CreatePreciousInput {
  namespace: string;
  content: string;
  contextMessageIds?: string[];
  source?: string;
  /** 导入时带着原来的时间；不传就是现在。 */
  createdAt?: string | null;
  /** 调用方给的键：同一 namespace 下同一个键只存一条，再写返回已有的那条（重试不会多出一份）。 */
  clientKey?: string | null;
}

export async function createPrecious(db: D1Database, input: CreatePreciousInput): Promise<PreciousRow> {
  return (await createPreciousOnce(db, input)).row;
}

/** createPrecious, saying whether it was written now (false: one with the same client key was already there). */
export async function createPreciousOnce(db: D1Database, input: CreatePreciousInput): Promise<{ row: PreciousRow; created: boolean }> {
  const clientKey = input.clientKey || null;
  if (clientKey) {
    const had = (await getPreciousByClientKey(db, input.namespace, clientKey)) ?? (await adoptKeyless(db, input.namespace, input.content, clientKey));
    if (had) return { row: had, created: false };
  }
  const id = newId("pcz");
  const now = nowIso();
  const record: PreciousRow = {
    id,
    namespace: input.namespace,
    content: input.content,
    context_message_ids: JSON.stringify(input.contextMessageIds ?? []),
    source: input.source ?? "human",
    pinned: 1,
    created_at: input.createdAt || now,
    last_injected_at: null,
    client_key: clientKey
  };

  await db
    .prepare(
      // OR IGNORE: two writes with one client key at once, the later one finds the first (below).
      `INSERT OR IGNORE INTO precious (id, namespace, content, context_message_ids, source, pinned, created_at, last_injected_at, client_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      record.id,
      record.namespace,
      record.content,
      record.context_message_ids,
      record.source,
      record.pinned,
      record.created_at,
      record.last_injected_at,
      record.client_key
    )
    .run();

  if (clientKey) {
    const kept = await getPreciousByClientKey(db, input.namespace, clientKey);
    if (kept && kept.id !== id) return { row: kept, created: false };
  }
  return { row: record, created: true };
}

/**
 * One with the same content written without a key (before the caller sent keys, or by an Aelios that did not know
 * them) is the same keepsake: it takes the key, so it is found by it from now on, and nothing new is written.
 */
async function adoptKeyless(db: D1Database, namespace: string, content: string, clientKey: string): Promise<PreciousRow | null> {
  const old = await db
    .prepare("SELECT id FROM precious WHERE namespace = ? AND client_key IS NULL AND content = ? ORDER BY created_at LIMIT 1")
    .bind(namespace, content)
    .first<{ id: string }>();
  if (!old) return null;
  // OR IGNORE: another write took the key meanwhile; the row that has it is the one.
  await db
    .prepare("UPDATE OR IGNORE precious SET client_key = ? WHERE namespace = ? AND id = ? AND client_key IS NULL")
    .bind(clientKey, namespace, old.id)
    .run();
  return getPreciousByClientKey(db, namespace, clientKey);
}

async function getPreciousByClientKey(db: D1Database, namespace: string, clientKey: string): Promise<PreciousRow | null> {
  const row = await db
    .prepare("SELECT * FROM precious WHERE namespace = ? AND client_key = ?")
    .bind(namespace, clientKey)
    .first<PreciousRow>();
  return row ?? null;
}

export async function getPreciousById(
  db: D1Database,
  input: { namespace: string; id: string }
): Promise<PreciousRow | null> {
  const row = await db
    .prepare("SELECT * FROM precious WHERE namespace = ? AND id = ?")
    .bind(input.namespace, input.id)
    .first<PreciousRow>();
  return row ?? null;
}

export async function listPrecious(
  db: D1Database,
  input: { namespace: string; limit: number }
): Promise<PreciousRow[]> {
  const limit = Math.min(Math.max(Math.floor(input.limit), 1), 200);
  const result = await db
    .prepare(
      `SELECT * FROM precious WHERE namespace = ? AND pinned = 1
       ORDER BY created_at DESC LIMIT ?`
    )
    .bind(input.namespace, limit)
    .all<PreciousRow>();
  return result.results ?? [];
}

export async function deletePrecious(
  db: D1Database,
  input: { namespace: string; id: string }
): Promise<boolean> {
  const r = await db
    .prepare("DELETE FROM precious WHERE namespace = ? AND id = ?")
    .bind(input.namespace, input.id)
    .run();
  return (r.meta?.changes ?? 0) > 0;
}

// 闸三：记 last_injected_at，近期注入过的降权 (不动 importance/pinned)。
export async function markPreciousInjected(
  db: D1Database,
  input: { namespace: string; ids: string[] }
): Promise<void> {
  const ids = uniqueStrings(input.ids);
  if (ids.length === 0) return;
  const stamp = nowIso();
  for (let i = 0; i < ids.length; i += SQLITE_BIND_BATCH_SIZE) {
    const batch = ids.slice(i, i + SQLITE_BIND_BATCH_SIZE);
    const placeholders = batch.map(() => "?").join(", ");
    await db
      .prepare(
        `UPDATE precious SET last_injected_at = ? WHERE namespace = ? AND id IN (${placeholders})`
      )
      .bind(stamp, input.namespace, ...batch)
      .run();
  }
}
