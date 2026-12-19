import { sha256Hex } from "../../utils/hash";
import { newId } from "../../utils/ids";
import { nowIso } from "../../utils/time";
import { bigrams, normalized } from "../chatArchive";

// =====================================================================
// 手记 journal：模型自己的日记，只增不改。表见 migrations/0041_journal.sql。
// 不进向量库、不进召回；retention、Dream、rolling 等任何自动整理流程都不读这张表。
// 读它的只有 journal 工具、/v1/journal、wake_up 的条数摘要和导出导入。
// =====================================================================

export const JOURNAL_CONTENT_MAX = 8000;
export const JOURNAL_PAGE_DEFAULT = 20;
export const JOURNAL_PAGE_MAX = 100;
export const JOURNAL_CLIENT_KEY_MAX = 200;
const QUERY_TERM_MAX = 120;
const QUERY_TERMS_MAX = 8;

export interface JournalEntryRow {
  id: string;
  namespace: string;
  content: string;
  /** YYYY-MM-DD：这条记的是哪天。 */
  entry_date: string;
  /** 谁写的：mcp、human、import，或 REST 调用方给的值。 */
  source: string;
  client_key: string | null;
  created_at: string;
}

export interface JournalPage {
  rows: JournalEntryRow[];
  hasMore: boolean;
  nextOffset: number | null;
}

// 超长、日期不对、搜索词不对：调用方把 message 原样交给对方。
export class JournalError extends Error {}

const COLUMNS = "id, namespace, content, entry_date, source, client_key, created_at";

// 按字符数，和 SQLite 的 length() 一致。
function charCount(text: string): number {
  return Array.from(text).length;
}

/** YYYY-MM-DD 且是日历上真有的一天。 */
export function isJournalDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** 超长时给对方的话：一律说明上限、请拆开。MCP 写入的粗略长度检查也用这一句。 */
export function journalTooLong(size: number): JournalError {
  return new JournalError(
    `Entry is too long (${size} characters); one entry holds at most ${JOURNAL_CONTENT_MAX}. Split it into several entries`
  );
}

function checkContent(content: string): void {
  if (!content.trim()) throw new JournalError("content is required");
  const size = charCount(content);
  if (size > JOURNAL_CONTENT_MAX) throw journalTooLong(size);
}

async function getByClientKey(db: D1Database, namespace: string, clientKey: string): Promise<JournalEntryRow | null> {
  return db
    .prepare(`SELECT ${COLUMNS} FROM journal_entries WHERE namespace = ? AND client_key = ?`)
    .bind(namespace, clientKey)
    .first<JournalEntryRow>();
}

/**
 * 写一条。只增不改：没有改正文的路。
 * 带 clientKey 时同一空间同一个键只存一条，再写返回已有的那条 (created: false)，不改它。
 */
export async function writeJournalEntry(
  db: D1Database,
  input: {
    namespace: string;
    content: string;
    entryDate: string;
    source: string;
    clientKey?: string | null;
    /** 导入时带着原来的时间；不传就是现在。 */
    createdAt?: string | null;
  }
): Promise<{ entry: JournalEntryRow; created: boolean }> {
  checkContent(input.content);
  if (!isJournalDate(input.entryDate)) throw new JournalError("date must be YYYY-MM-DD");
  const clientKey = input.clientKey || null;
  if (clientKey && clientKey.length > JOURNAL_CLIENT_KEY_MAX) {
    throw new JournalError(`client_key is at most ${JOURNAL_CLIENT_KEY_MAX} characters`);
  }
  if (clientKey) {
    const had = await getByClientKey(db, input.namespace, clientKey);
    if (had) return { entry: had, created: false };
  }

  const entry: JournalEntryRow = {
    id: newId("jnl"),
    namespace: input.namespace,
    content: input.content,
    entry_date: input.entryDate,
    source: input.source,
    client_key: clientKey,
    created_at: input.createdAt || nowIso()
  };
  const scope = await sha256Hex(input.namespace);
  // 正文和倒排放在同一批 (D1 的 batch 是一个事务)。OR IGNORE：同一个 client_key 同时写两次，
  // 后一次什么都不写，下面按键找回先写成的那条；倒排那句也就找不到这次的 id，不会多写。
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO journal_entries (id, namespace, content, entry_date, source, client_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(entry.id, entry.namespace, entry.content, entry.entry_date, entry.source, entry.client_key, entry.created_at),
    db
      .prepare("INSERT INTO journal_fts (rowid, space, body) SELECT rowid, ?, ? FROM journal_entries WHERE id = ?")
      .bind(scope, bigrams(normalized(entry.content)), entry.id)
  ]);

  const changes = inserted?.meta?.changes ?? 0;
  if (clientKey) {
    const kept = await getByClientKey(db, input.namespace, clientKey);
    if (kept && kept.id !== entry.id) return { entry: kept, created: false };
    if (!kept) throw new Error("journal: the entry was not written");
  } else if (changes === 0) {
    // OR IGNORE 只为同一个 client_key 并发写入而设；没带键时什么都没写进去就是出错了，不能当成写好了。
    throw new Error("journal: the entry was not written");
  }
  return { entry, created: true };
}

export async function getJournalEntry(db: D1Database, input: { namespace: string; id: string }): Promise<JournalEntryRow | null> {
  return db
    .prepare(`SELECT ${COLUMNS} FROM journal_entries WHERE namespace = ? AND id = ?`)
    .bind(input.namespace, input.id)
    .first<JournalEntryRow>();
}

/** 人或模型明确要忘掉某一条时用。没有批量清空。 */
export async function deleteJournalEntry(db: D1Database, input: { namespace: string; id: string }): Promise<boolean> {
  const result = await db
    .prepare("DELETE FROM journal_entries WHERE namespace = ? AND id = ?")
    .bind(input.namespace, input.id)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

interface RangeInput {
  namespace: string;
  /** 含这一天。 */
  from?: string | null;
  /** 含这一天。 */
  to?: string | null;
  limit?: number;
  offset?: number;
}

function readRange(input: RangeInput): { from: string | null; to: string | null; limit: number; offset: number } {
  const from = input.from || null;
  const to = input.to || null;
  if (from !== null && !isJournalDate(from)) throw new JournalError("from must be YYYY-MM-DD");
  if (to !== null && !isJournalDate(to)) throw new JournalError("to must be YYYY-MM-DD");
  if (from && to && from > to) throw new JournalError("from must not be later than to");
  const limit = Math.min(Math.max(Math.floor(input.limit ?? JOURNAL_PAGE_DEFAULT), 1), JOURNAL_PAGE_MAX);
  const offset = Math.max(Math.floor(input.offset ?? 0), 0);
  return { from, to, limit, offset };
}

function toPage(rows: JournalEntryRow[], limit: number, offset: number): JournalPage {
  const hasMore = rows.length > limit;
  return { rows: rows.slice(0, limit), hasMore, nextOffset: hasMore ? offset + limit : null };
}

/** 按日期倒序 (同一天按写下的时间倒序) 翻；from / to 限定日期区间。 */
export async function listJournalEntries(db: D1Database, input: RangeInput): Promise<JournalPage> {
  const { from, to, limit, offset } = readRange(input);
  const result = await db
    .prepare(
      `SELECT ${COLUMNS} FROM journal_entries
       WHERE namespace = ? AND entry_date >= ? AND entry_date <= ?
       ORDER BY entry_date DESC, created_at DESC, rowid DESC LIMIT ? OFFSET ?`
    )
    .bind(input.namespace, from ?? "0000-00-00", to ?? "9999-99-99", limit + 1, offset)
    .all<JournalEntryRow>();
  return toPage(result.results ?? [], limit, offset);
}

/** 搜索词按空白切成几个词，每个词都要原样出现 (不分大小写)；每个词 2-120 字，最多 8 个。 */
export function journalQueryTerms(query: string): string[] {
  const terms = [...new Set(normalized(query).split(/\s+/).filter(Boolean))];
  if (terms.length === 0) throw new JournalError("query is required");
  if (terms.length > QUERY_TERMS_MAX) throw new JournalError(`Use at most ${QUERY_TERMS_MAX} keywords`);
  for (const term of terms) {
    const length = charCount(term);
    if (length < 2 || length > QUERY_TERM_MAX) {
      throw new JournalError(`Each keyword needs 2 to ${QUERY_TERM_MAX} characters ("${term}")`);
    }
  }
  return terms;
}

/** 关键词搜索，按日期倒序。做法同 search_chat：FTS 里存相邻两字的 bigram，查询词也拆成 bigram 当短语匹配。 */
export async function searchJournalEntries(db: D1Database, input: RangeInput & { query: string }): Promise<JournalPage> {
  const terms = journalQueryTerms(input.query);
  const { from, to, limit, offset } = readRange(input);
  const scope = await sha256Hex(input.namespace);
  const match = [`space : "${scope}"`, ...terms.map((term) => `body : "${bigrams(term)}"`)].join(" AND ");
  const result = await db
    .prepare(
      `SELECT j.id, j.namespace, j.content, j.entry_date, j.source, j.client_key, j.created_at FROM journal_fts f
       JOIN journal_entries j ON j.rowid = f.rowid
       WHERE journal_fts MATCH ? AND j.namespace = ? AND j.entry_date >= ? AND j.entry_date <= ?
       ORDER BY j.entry_date DESC, j.created_at DESC, j.rowid DESC LIMIT ? OFFSET ?`
    )
    .bind(match, input.namespace, from ?? "0000-00-00", to ?? "9999-99-99", limit + 1, offset)
    .all<JournalEntryRow>();
  return toPage(result.results ?? [], limit, offset);
}

/** wake_up 用的一行摘要：一共几条、最近一条是哪天。不带正文。 */
export async function journalSummary(db: D1Database, namespace: string): Promise<{ count: number; latest: string | null }> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n, MAX(entry_date) AS latest FROM journal_entries WHERE namespace = ?")
    .bind(namespace)
    .first<{ n: number; latest: string | null }>();
  return { count: row?.n ?? 0, latest: row?.latest ?? null };
}

/**
 * 列表和搜索给的预览：短的原样给，长的截一段并标 truncated，要全文用 read。
 * 有搜索词时这一段从第一个词出现的地方附近开始。
 */
export function journalPreview(content: string, terms: string[] = [], max = 300): { text: string; truncated: boolean } {
  const chars = Array.from(content);
  if (chars.length <= max) return { text: content, truncated: false };
  let start = 0;
  const lower = normalized(content);
  for (const term of terms) {
    const at = lower.indexOf(term);
    if (at >= 0) {
      start = Math.max(0, Array.from(content.slice(0, at)).length - 60);
      break;
    }
  }
  start = Math.min(start, chars.length - max);
  const end = start + max;
  return { text: `${start > 0 ? "…" : ""}${chars.slice(start, end).join("")}${end < chars.length ? "…" : ""}`, truncated: true };
}
