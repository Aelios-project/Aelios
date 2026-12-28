import {
  BackupError,
  backupTables,
  COLLECTION_FILE_MAX,
  indexRestored,
  lastBackup,
  markBackup,
  readBackupRows,
  writeBackupRows
} from "../db/v2";
import { upsertLongtailEmbedding } from "../db/v2/longtail";
import { ownerOnly } from "../gateway/admin";
import { loadConfig } from "../gateway/config";
import { backfillFts } from "../memory/fts";
import { upsertMemoryEmbedding } from "../memory/embedding";
import type { Env, MemoryRecord } from "../types";
import { json as answer, openAiError } from "../utils/json";
import { isRecord, readJsonObject, readNonNegativeInt } from "../utils/request";

// 全量备份 (管理页「导入导出 → 备份」)。每个空间的都带，只有主密钥和维护密钥能用。
// 打包、拆包、进度都在浏览器里：这边一次只读写一小批，库多大都不会超时，也不费多少 CPU。
//
//   GET  /v1/backup                        上次备份是哪天；?all=1 再加上每张表几行、收藏多大、配置
//   GET  /v1/backup/rows?table=&after=     一页内容
//   POST /v1/backup/done                   存到她硬盘了，记下日期
//   POST /v1/backup/rows                   写回一批 { table, rows }。已经有的不动；409 是里面有回不来的 (撤回过、跟表的规矩对不上)，拆开再来
//   PUT  /v1/backup/file?key=              写回收藏的一件原文件
//   POST /v1/backup/index                  { namespace }：补一批记忆和近几天原话的搜索索引，indexed 为 0 就是补完了
// 收藏的原文件用 /v1/collection/:id/file 读。

/** 收藏在 R2 里的名字 (src/db/v2/collection.ts 的 objectKey)：空间/年/日期 名字-短id.后缀。 */
const FILE_KEY = /^[^/]{1,120}\/\d{4}\/[^/]{1,240}$/;

/** 里面是她的全部内容，浏览器不留一份。 */
const json = (data: unknown) => answer(data, { headers: { "cache-control": "no-store" } });

export async function handleBackupApi(request: Request, env: Env): Promise<Response> {
  const refuse = async (message: string, status: number, code?: string) => {
    await request.body?.cancel().catch(() => {});
    return openAiError(message, status, code);
  };
  if (!await ownerOnly(request, env)) return refuse("Owner key required", 401, "authentication_error");
  const url = new URL(request.url);
  try {
    switch (`${request.method} ${url.pathname}`) {
      case "GET /v1/backup": {
        const when = await lastBackup(env.DB);
        if (url.searchParams.get("all") !== "1") return json({ data: when });
        const tables = await backupTables(env.DB);
        const files = await env.DB.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM collection_items WHERE state = 'kept'").first<{ count: number; bytes: number }>();
        // 配置里没有密钥 (密钥在 Worker 的 Secrets 里)；上游地址是这个账号自己的，换了号也用不上。
        const { upstream: _upstream, ...config } = await loadConfig(env);
        return json({ data: { ...when, tables, files: { ...files, storage: Boolean(env.COLLECTION) }, config } });
      }
      case "GET /v1/backup/rows":
        return json({ data: await readBackupRows(env.DB, url.searchParams.get("table") ?? "", readNonNegativeInt(url.searchParams.get("after") ?? 0, 0, Number.MAX_SAFE_INTEGER)) });
      case "POST /v1/backup/done":
        return json({ data: { last: await markBackup(env.DB) } });
      case "POST /v1/backup/rows": {
        const body = await readJsonObject(request);
        const rows = Array.isArray(body?.rows) ? body.rows.filter(isRecord) : [];
        return json({ data: await restore(env, String(body?.table ?? ""), rows) });
      }
      case "PUT /v1/backup/file": {
        const key = url.searchParams.get("key") ?? "";
        const length = Number(request.headers.get("content-length") ?? Number.NaN);
        if (!FILE_KEY.test(key) || !request.body || !(length > 0) || length > COLLECTION_FILE_MAX) return refuse("Not a file of the collection", 400);
        if (!env.COLLECTION) return refuse("Collection storage is off: bind an R2 bucket to this Worker as COLLECTION", 503);
        // 桶里已经有的不动，跟别的内容一个规矩。
        if (await env.COLLECTION.head(key)) return ((await request.body.cancel().catch(() => {})), json({ data: { key } }));
        const type = request.headers.get("content-type") ?? "";
        await env.COLLECTION.put(key, request.body, { httpMetadata: { contentType: /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : "application/octet-stream" } });
        return json({ data: { key } });
      }
      case "POST /v1/backup/index": {
        const body = await readJsonObject(request);
        if (typeof body?.namespace !== "string") return openAiError("namespace is required", 400);
        const done = await backfillFts(env.DB, { namespace: body.namespace, limit: 40 });
        return json({ data: { indexed: done.memoriesIndexed + done.messagesIndexed } });
      }
      default:
        return refuse("Not found", 404);
    }
  } catch (error) {
    if (!(error instanceof BackupError)) throw error;
    return error.message === "blocked" ? openAiError("Some of these cannot come back: withdrawn here, or not what this table takes", 409, "blocked") : openAiError(error.message, 400);
  }
}

async function restore(env: Env, table: string, rows: Record<string, unknown>[]): Promise<{ written: number; held: number; unindexed: number }> {
  const done = await writeBackupRows(env.DB, table, rows);
  // 索引和向量按送来的每一行补，不只补刚写进去的：上一次写完了、回话却断在路上的，这一次补齐。
  if (table === "chat_archive" || table === "journal_entries") await indexRestored(env.DB, table, rows);
  return { ...done, unindexed: await embedRestored(env, table, rows) };
}

/** 向量不在库里，重新算。已经有的不再算；没算成的数出来告诉页面，再恢复一次会补上 (记忆的夜里也会自己补)。 */
async function embedRestored(env: Env, table: string, rows: Record<string, unknown>[]): Promise<number> {
  if (!env.VECTORIZE || (table !== "memories" && table !== "longtail")) return 0;
  const vectorOf = (row: Record<string, unknown>) => (table === "longtail" ? `lt_${row.id}` : row.status === "active" ? row.vector_id : null);
  const wanted = rows.filter((row) => typeof vectorOf(row) === "string");
  if (!wanted.length) return 0;
  try {
    const here = new Set((await env.VECTORIZE.getByIds(wanted.map((row) => vectorOf(row) as string))).map((vector) => vector.id));
    const done = await Promise.all(wanted.filter((row) => !here.has(vectorOf(row) as string)).map((row) => (table === "longtail"
      ? upsertLongtailEmbedding(env, { id: String(row.id), namespace: String(row.namespace), content: String(row.content) })
      : upsertMemoryEmbedding(env, row as unknown as MemoryRecord)
    ).catch((error) => {
      console.error("backup: could not embed a restored row", { table, id: row.id, error: String(error) });
      return false;
    })));
    return done.filter((ok) => !ok).length;
  } catch (error) {
    console.error("backup: could not look for vectors", { table, error: String(error) });
    return wanted.length;
  }
}
