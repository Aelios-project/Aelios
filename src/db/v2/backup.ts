import { bigrams, normalized } from "../chatArchive";
import { sha256Hex } from "../../utils/hash";
import { nowIso } from "../../utils/time";

// =====================================================================
// 全量备份：把整个库里她的东西一页页读出去，和一份份写回来。接口在 src/api/backup.ts，打包和拆包在管理页的浏览器里做。
// 只有这里列着的表进备份。新加的表要么写进 BACKUP_TABLES，要么写进 LEFT_OUT 说明为什么不带 (tests/backup.test.ts 对着库数)。
// =====================================================================

interface BackupTable {
  /** 一次读多少行。 */
  page?: number;
  /** 一次写回多少行：写完还要一条条建索引和向量的，少一点。 */
  step?: number;
  where?: string;
  /** 只在这个库里有意义、写回去也没用的列。 */
  drop?: string[];
  /** 没有 rowid 的表按这几列排，用 OFFSET 翻。 */
  order?: string;
  /** 有 content 一列、可能很长的：一页还要看加起来多长。 */
  long?: boolean;
  /** 写回时一批最多多少字。要逐字建索引的少一点，免费档一次只有 10 毫秒 CPU。 */
  chars?: number;
  /** 跟着别的东西走的行：[撤回名单里的前缀, 它跟着谁]。哪一件在这里撤回过，它就不回来。 */
  follows?: ["memory" | "message" | "candidate", string][];
}

/** 写回去也照这个先后：后面的认得前面的。撤回名单放最后，不然它会挡住备份里自己的行。 */
export const BACKUP_TABLES: Record<string, BackupTable> = {
  memories: { step: 8, long: true },
  memory_lifecycle: { follows: [["memory", "memory_id"]] },
  // id 是这个库自己排的号：带过去会撞上别的关系。
  memory_relations: { drop: ["id"], follows: [["memory", "src_id"], ["memory", "dst_id"]] },
  memory_revisions: { long: true, follows: [["memory", "memory_id"]] },
  memory_candidates: { long: true },
  precious: {},
  longtail: { step: 8, long: true },
  glossary: {},
  notebook_pages: { long: true },
  journal_entries: { long: true, chars: 15_000, drop: ["rowid"] },
  current_handoffs: {},
  digest: {},
  daily_log: {},
  weekly_log: {},
  monthly_log: {},
  folded_week: {},
  conversations: {},
  messages: { long: true, follows: [["message", "id"]] },
  summaries: {},
  chat_archive: { long: true, follows: [["message", "id"]], chars: 15_000, drop: ["rowid"] },
  imported_messages: { long: true, follows: [["message", "id"]] },
  memory_imports: {},
  memory_import_chunks: {},
  memory_import_candidates: { follows: [["candidate", "candidate_id"]] },
  collection_items: { page: 40, where: "state = 'kept'", drop: ["rowid", "ticket", "ticket_until"] },
  dream_runs: { where: "status NOT IN ('queued', 'running')" },
  processing_cursors: { where: "name NOT LIKE 'backup:%'" },
  memory_revocations: { order: "namespace, ref" }
};

/** 不进备份的表，和不带它的原因。 */
export const LEFT_OUT: Record<string, string> = {
  admin_deployment_github: "密钥", admin_deployment_update: "密钥", admin_release_update: "密钥", chatgpt_connection: "密钥", chatgpt_login_pending: "密钥",
  gateway_config: "单独放在 backup.json 里，只写回空的新库",
  cache_entries: "缓存", perception_cache: "缓存",
  chat_archive_fts: "索引，写回时重建", journal_fts: "索引，写回时重建", memory_fts: "索引，写回时重建", message_fts: "索引，写回时重建",
  fts_entry_map: "索引，写回时重建", fts_maintenance_state: "索引，写回时重建", memory_triggers: "夜里按记忆重建",
  memory_type_counts: "触发器自己数", memory_candidate_counts: "触发器自己数", message_hour_counts: "触发器自己数",
  diary_jobs: "正在跑的任务", idempotency_keys: "正在跑的任务", rolling_inbox: "正在跑的任务", memory_injection_receipts: "次数已经记在记忆上",
  gateway_exchanges: "几天就清的请求记录", memory_events: "几天就清的运行记录", usage_logs: "用量", users: "没有内容"
};

const PAGE = 200;
/** 一页的正文加起来最多多少字：长的一条有十几万字，两百条放在一起 Worker 吃不下。 */
const PAGE_CHARS = 2_000_000;
const BATCH_CHARS = 200_000;
const LAST = "backup:last";
const INDEX_BYTES = 1_300_000;

export class BackupError extends Error {}

export async function backupTables(db: D1Database): Promise<{ name: string; rows: number; step: number; chars: number }[]> {
  const names = Object.keys(BACKUP_TABLES);
  // 一次最多五个 UNION (D1 的上限)，所以一张张数；放在一个 batch 里只算一次来回。
  const counted = await db.batch<{ n: number }>(names.map((name) => {
    const { where } = BACKUP_TABLES[name];
    return db.prepare(`SELECT COUNT(*) AS n FROM ${name}${where ? ` WHERE ${where}` : ""}`);
  }));
  return names.map((name, at) => ({ name, rows: counted[at].results?.[0]?.n ?? 0, step: BACKUP_TABLES[name].step ?? 50, chars: BACKUP_TABLES[name].chars ?? BATCH_CHARS }));
}

/** 从 after 往后的一页。next 是下一页从哪里接，null 是读完了。 */
export async function readBackupRows(db: D1Database, name: string, after: number): Promise<{ rows: Record<string, unknown>[]; next: number | null }> {
  const table = Object.hasOwn(BACKUP_TABLES, name) ? BACKUP_TABLES[name] : null;
  if (!table) throw new BackupError(`${name} is not in the backup`);
  const page = table.page ?? PAGE;
  const where = table.where ? [table.where] : [];
  if (table.order) {
    const found = await db.prepare(`SELECT * FROM ${name}${where.length ? ` WHERE ${where}` : ""} ORDER BY ${table.order} LIMIT ? OFFSET ?`).bind(page, after).all<Record<string, unknown>>();
    const rows = found.results ?? [];
    return { rows, next: rows.length === page ? after + rows.length : null };
  }
  const rowsAfter = `SELECT rowid AS backup_row, * FROM ${name} WHERE ${["rowid > ?", ...where].join(" AND ")} ORDER BY rowid LIMIT ?`;
  // 第一行再长也要给，不然永远翻不过去。
  const sized = `WITH page AS (${rowsAfter}), sized AS (SELECT *, SUM(LENGTH(content)) OVER (ORDER BY backup_row) AS backup_chars FROM page)
    SELECT *, (SELECT COUNT(*) FROM page) AS backup_found FROM sized
    WHERE backup_chars <= ${PAGE_CHARS} OR backup_row = (SELECT MIN(backup_row) FROM page) ORDER BY backup_row`;
  const found = await db.prepare(table.long ? sized : rowsAfter).bind(after, page).all<Record<string, unknown>>();
  const rows = found.results ?? [];
  const looked = table.long ? Number(rows[0]?.backup_found ?? 0) : rows.length;
  const next = looked === page || rows.length < looked ? Number(rows.at(-1)?.backup_row) : null;
  const drop = ["backup_row", "backup_chars", "backup_found", ...(table.drop ?? [])];
  for (const row of rows) for (const column of drop) delete row[column];
  return { rows, next };
}

/**
 * 写回一批。已经有的不动 (同一份备份写两遍，第二遍什么都不变)；held 是没能回来的：在这里撤回过，或者和这里的另一件撞了。
 * 碰到撤回名单里的行，触发器会让整批都不写；跟表的规矩对不上的也是。抛 BackupError("blocked")，
 * 调用方对半拆开再来，剩下单独一行还不行就是它回不来，数得出来，不会悄悄少掉。
 */
export async function writeBackupRows(db: D1Database, name: string, rows: Record<string, unknown>[]): Promise<{ written: number; held: number }> {
  const table = Object.hasOwn(BACKUP_TABLES, name) ? BACKUP_TABLES[name] : null;
  if (!table) throw new BackupError(`${name} is not in the backup`);
  if (!rows.length) return { written: 0, held: 0 };
  // 列名只认这个库里真有的：旧备份少几列、新备份多几列都能写，文件里写了别的也进不了 SQL。
  const info = await db.prepare(`PRAGMA table_info(${name})`).all<{ name: string }>();
  const columns = (info.results ?? []).map((column) => column.name)
    .filter((column) => !table.drop?.includes(column) && rows.some((row) => row[column] !== undefined));
  if (!columns.length) throw new BackupError(`No columns of ${name} in these rows`);
  let fresh = rows;
  if (name === "messages") {
    // 写回来的近几天原话不是新聊的，白天整理的收件箱里不留它们。跟写入放在一个事务里：断在哪儿都不会再整理一遍；
    // 这里本来就有的不算，正等着整理的照样等着。
    const here = await db.prepare("SELECT id FROM messages WHERE id IN (SELECT value FROM json_each(?))").bind(idsOf(rows)).all<{ id: string }>();
    const known = new Set((here.results ?? []).map((row) => row.id));
    fresh = rows.filter((row) => !known.has(String(row.id)));
    if (!fresh.length) return { written: 0, held: 0 };
  }
  const from = columns.map((column) => `value->>'$.${column}'`).join(", ");
  // 有的表没有触发器守着，有的触发器只是悄悄跳过：这里先挑出来，数得出来。
  const space = columns.includes("namespace") ? "r.namespace = value->>'$.namespace' AND " : "";
  const refs = (table.follows ?? []).map(([kind, column]) => `'${kind}:' || (value->>'$.${column}')`).join(", ");
  const gone = refs ? `EXISTS (SELECT 1 FROM memory_revocations r WHERE ${space}r.ref IN (${refs}))` : "0";
  // 换了个 id、却和这里的另一件撞了的 (同名的小本本、同一条候选)：也没写进去，不能算成已有。
  const lost = columns.includes("id") ? ` OR NOT EXISTS (SELECT 1 FROM ${name} h WHERE h.id = value->>'$.id'${space ? " AND h.namespace = value->>'$.namespace'" : ""})` : "";
  const sent = JSON.stringify(fresh);
  try {
    const [written, held] = await db.batch<{ n: number }>([
      db.prepare(`INSERT INTO ${name} (${columns.join(", ")}) SELECT ${from} FROM json_each(?) WHERE NOT ${gone} ON CONFLICT DO NOTHING RETURNING 1 AS n`).bind(sent),
      db.prepare(`SELECT COUNT(*) AS n FROM json_each(?) WHERE ${gone}${lost}`).bind(sent),
      ...(name === "messages" ? [db.prepare("DELETE FROM rolling_inbox WHERE message_id IN (SELECT value FROM json_each(?))").bind(idsOf(fresh))] : [])
    ]);
    return { written: written.results?.length ?? 0, held: held.results?.[0]?.n ?? 0 };
  } catch (error) {
    if (/revoked|already superseded|constraint failed/i.test(String(error))) throw new BackupError("blocked");
    throw error;
  }
}

const idsOf = (rows: Record<string, unknown>[]): string => JSON.stringify(rows.map((row) => row.id));

/** 聊天档案和手记的搜索索引。没建的才建，写到一半断掉的再来一遍也对。 */
export async function indexRestored(db: D1Database, name: "chat_archive" | "journal_entries", rows: Record<string, unknown>[]): Promise<void> {
  const index = name === "chat_archive" ? "chat_archive_fts" : "journal_fts";
  // 一个字记成九个字节，一条参数最多 2 MB：按空间分，再按大小分。
  const parts: { namespace: string; size: number; rows: { id: unknown; tokens: string }[] }[] = [];
  const filling = new Map<string, (typeof parts)[number]>();
  for (const row of rows) {
    const namespace = String(row.namespace);
    const tokens = bigrams(normalized(String(row.content ?? "")));
    let part = filling.get(namespace);
    if (!part || part.size + tokens.length > INDEX_BYTES) {
      part = { namespace, size: 0, rows: [] };
      filling.set(namespace, part);
      parts.push(part);
    }
    part.rows.push({ id: row.id, tokens });
    part.size += tokens.length;
  }
  for (const part of parts) {
    await db.prepare(`INSERT INTO ${index} (rowid, space, body)
      SELECT a.rowid, ?, j.value->>'tokens' FROM json_each(?) j CROSS JOIN ${name} a ON a.namespace = ? AND a.id = j.value->>'id'
      WHERE NOT EXISTS (SELECT 1 FROM ${index} f WHERE f.rowid = a.rowid)`).bind(await sha256Hex(part.namespace), JSON.stringify(part.rows), part.namespace).run();
  }
}

export async function lastBackup(db: D1Database): Promise<{ last: string | null; since: string | null }> {
  const [last, first] = await db.batch<{ value: string | null }>([
    db.prepare("SELECT value FROM processing_cursors WHERE name = ?").bind(LAST),
    db.prepare("SELECT MIN(created_at) AS value FROM memories")
  ]);
  return { last: last.results?.[0]?.value ?? null, since: first.results?.[0]?.value ?? null };
}

export async function markBackup(db: D1Database): Promise<string> {
  const at = nowIso();
  await db.prepare("INSERT INTO processing_cursors (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .bind(LAST, at, at).run();
  return at;
}
