// 导入整理好的条目 (md / jsonl / 别处导出的 json)。
//
// 两种做法：
// - direct：直接写进库。带 fact_key 的按 key 写 (改过的会改写，旧版留在 memory_revisions)；
//   跟库里一字不差的跳过；跟库里某条很像的不硬写，排进审核页「导入的」等人定；其余新建。
// - review：全部排进审核页「导入的」，一条条过。
// 「珍贵」的条目两种做法都直接收进珍贵 (那是人亲手标的，不过审核)，一字不差的跳过。
// 「手记」的条目也一样，原样收回手记 (entry_date、created_at 用原来的)。同一天、正文只差空白的算已有，跳过：
// 旧的 md 导出把段落间空行并掉了，md 续行的首尾空白也留不住，这样导回同一空间也不会多出一份。
// 手记日期晚于今天也照收 (恢复备份、跨时区都会遇到)，这是有意的；日历上不存在的日期在解析时就跳过了。
//
// 导入的记忆 created_at 用原来的日期，updated_at 是现在：过期按 updated_at 算，不能一导进来就过期。

import { isWorldKnowledge, WORLD_FACT_TYPE } from "../canonicalTypes";
import { importOrigin } from "../provenance";
import { createImportCandidate, createPrecious, upsertMemoryByFactKey, writeJournalEntry } from "../../db/v2";
import type { Env } from "../../types";
import { sha256Hex } from "../../utils/hash";
import { formatDateLabel } from "../../utils/time";
import { readDreamTimeZoneFromEnv } from "../dreamEnv";
import { neutralizeMemoryTags } from "../../utils/sanitize";
import { findSimilarActiveMemory } from "../dedupGate";
import type { ImportEntry } from "./memoryText";

export type EntryImportMode = "direct" | "review";
export type EntryImportAction = "created" | "updated" | "unchanged" | "duplicate" | "queued" | "precious" | "journal" | "failed";

export interface EntryImportItem {
  index: number;
  action: EntryImportAction;
  memory_id?: string;
  candidate_id?: string;
  target_memory_id?: string;
  error?: string;
}

export interface EntryImportResult {
  counts: Record<EntryImportAction, number>;
  items: EntryImportItem[];
}

/** 直接导入写进 memories.source 的值。 */
export const ENTRY_IMPORT_SOURCE = "import";

function emptyCounts(): Record<EntryImportAction, number> {
  return { created: 0, updated: 0, unchanged: 0, duplicate: 0, queued: 0, precious: 0, journal: 0, failed: 0 };
}

/** 条目的日期 → created_at。只有日期的取当天正午 (UTC)，前后十一个时区里都还是那一天。 */
export function entryCreatedAt(entry: Pick<ImportEntry, "createdAt" | "date">): string | null {
  if (entry.createdAt) {
    const parsed = new Date(entry.createdAt);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  if (entry.date && /^\d{4}-\d{2}-\d{2}$/.test(entry.date)) {
    const parsed = new Date(`${entry.date}T12:00:00.000Z`);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return null;
}

/** 没带 fact_key 的条目用内容哈希当 key：同一条再导一次落到同一条上，不会多出一份。 */
export async function generatedImportFactKey(type: string, content: string): Promise<string> {
  const hash = await sha256Hex(content.trim());
  return `import:${type}:${hash.slice(0, 12)}`;
}

// 导入只写 8 类，判重不跨类别：同正文、同 key 都不拿世界知识当候选 (相似度那路在 findSimilarActiveMemory 里)。
async function findExactActive(env: Env, namespace: string, contents: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const unique = [...new Set(contents)];
  for (let index = 0; index < unique.length; index += 80) {
    const batch = unique.slice(index, index + 80);
    const result = await env.DB
      .prepare(
        `SELECT id, content FROM memories
         WHERE namespace = ? AND status = 'active'
           AND (version_status IS NULL OR version_status != 'superseded')
           AND type <> ?
           AND content IN (${batch.map(() => "?").join(", ")})`
      )
      .bind(namespace, WORLD_FACT_TYPE, ...batch)
      .all<{ id: string; content: string }>();
    for (const row of result.results ?? []) found.set(row.content, row.id);
  }
  return found;
}

// 同 key 的世界知识不算候选，但记进 worldKeys：那个 key 已被世界知识占着，导入条目不能拿它去 upsert
// (upsertMemoryByFactKey 会原地改写那条世界知识)。
async function findByFactKeys(
  env: Env, namespace: string, keys: string[]
): Promise<{ byKey: Map<string, { id: string; content: string }>; worldKeys: Set<string> }> {
  const found = new Map<string, { id: string; content: string }>();
  const worldKeys = new Set<string>();
  const unique = [...new Set(keys)];
  for (let index = 0; index < unique.length; index += 40) {
    const batch = unique.slice(index, index + 40);
    const marks = batch.map(() => "?").join(", ");
    const result = await env.DB
      .prepare(
        `SELECT m.id, m.content, m.type, COALESCE(m.fact_key, lc.fact_key) AS fact_key
         FROM memories m
         LEFT JOIN memory_lifecycle lc ON lc.memory_id = m.id
         WHERE m.namespace = ? AND m.status = 'active'
           AND (m.version_status IS NULL OR m.version_status != 'superseded')
           AND (m.fact_key IN (${marks}) OR (m.fact_key IS NULL AND lc.fact_key IN (${marks})))
         ORDER BY m.updated_at DESC`
      )
      .bind(namespace, ...batch, ...batch)
      .all<{ id: string; content: string; type: string; fact_key: string }>();
    for (const row of result.results ?? []) {
      if (isWorldKnowledge(row)) worldKeys.add(row.fact_key);
      else if (!found.has(row.fact_key)) found.set(row.fact_key, { id: row.id, content: row.content });
    }
  }
  // 同一个 key 既有普通记忆又有世界知识 (旧数据里 lifecycle 上的 key 可能重)：普通记忆优先持有，照常按 key 更新。
  for (const key of found.keys()) worldKeys.delete(key);
  return { byKey: found, worldKeys };
}

/** 已经排在审核页「导入的」里、还没批的同样正文：再导一次不重复排，也不绕过审核直接写。 */
async function findPendingImported(env: Env, namespace: string, contents: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const unique = [...new Set(contents)];
  for (let index = 0; index < unique.length; index += 80) {
    const batch = unique.slice(index, index + 80);
    const result = await env.DB
      .prepare(
        `SELECT c.id, c.content FROM memory_candidates c
         JOIN memory_import_candidates ic ON ic.candidate_id = c.id
         WHERE c.namespace = ? AND c.status = 'pending' AND c.content IN (${batch.map(() => "?").join(", ")})`
      )
      .bind(namespace, ...batch)
      .all<{ id: string; content: string }>();
    for (const row of result.results ?? []) found.set(row.content, row.id);
  }
  return found;
}

async function findExactPrecious(env: Env, namespace: string, contents: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  const unique = [...new Set(contents)];
  for (let index = 0; index < unique.length; index += 80) {
    const batch = unique.slice(index, index + 80);
    const result = await env.DB
      .prepare(`SELECT content FROM precious WHERE namespace = ? AND content IN (${batch.map(() => "?").join(", ")})`)
      .bind(namespace, ...batch)
      .all<{ content: string }>();
    for (const row of result.results ?? []) found.add(row.content);
  }
  return found;
}

/** 手记判重的键：日期加上空白归一化后的正文 (所有连续空白，含换行和空行，并成一个空格)。 */
export function journalDedupKey(entryDate: string, content: string): string {
  return `${entryDate}\n${content.replace(/\s+/g, " ").trim()}`;
}

/** 这几天里手记已有的条目，按 journalDedupKey 收。 */
async function findJournalKeys(env: Env, namespace: string, dates: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  const unique = [...new Set(dates)];
  for (let index = 0; index < unique.length; index += 80) {
    const batch = unique.slice(index, index + 80);
    const result = await env.DB
      .prepare(`SELECT entry_date, content FROM journal_entries WHERE namespace = ? AND entry_date IN (${batch.map(() => "?").join(", ")})`)
      .bind(namespace, ...batch)
      .all<{ entry_date: string; content: string }>();
    for (const row of result.results ?? []) found.add(journalDedupKey(row.entry_date, row.content));
  }
  return found;
}

// Imports are run by hand from the admin page, like the REST writes: forged tags neutralized, nothing removed or
// redacted, so an export imported again matches what is stored and adds no new version.
function neutralizeImportEntry(entry: ImportEntry): ImportEntry {
  return {
    ...entry,
    content: neutralizeMemoryTags(entry.content),
    factKey: entry.factKey === null ? null : neutralizeMemoryTags(entry.factKey),
    tags: entry.tags.map(neutralizeMemoryTags)
  };
}

/**
 * 导一小批条目 (后台页面一次送二十来条，D1 一次请求能做的子请求有限)。
 * startIndex 是这批第一条在整份里的序号，回报里的 index 用整份的序号。
 */
export async function importMemoryEntries(
  env: Env,
  input: {
    namespace: string;
    importId: string;
    entries: ImportEntry[];
    mode: EntryImportMode;
    startIndex?: number;
  }
): Promise<EntryImportResult> {
  const counts = emptyCounts();
  const items: EntryImportItem[] = [];
  const start = input.startIndex ?? 0;
  // Before any dedup lookup, so lookups compare the text as it will be stored.
  const entries = input.entries.map((entry) => neutralizeImportEntry(entry));
  const memoryEntries = entries.filter((entry) => entry.kind === "memory");
  const preciousEntries = entries.filter((entry) => entry.kind === "precious");
  const journalEntries = entries.filter((entry) => entry.kind === "journal");
  const timeZone = readDreamTimeZoneFromEnv(env);
  // 手记记的是哪天：条目自己的日期，没有就按写下的时间 (或现在) 在 Dream 时区算。
  const journalDate = (entry: ImportEntry) => {
    const createdAt = entryCreatedAt(entry);
    return entry.date ?? formatDateLabel(createdAt ? new Date(createdAt) : new Date(), timeZone);
  };

  const [exact, { byKey, worldKeys }, exactPrecious, pending, exactJournal] = await Promise.all([
    findExactActive(env, input.namespace, memoryEntries.map((entry) => entry.content)),
    findByFactKeys(env, input.namespace, memoryEntries.flatMap((entry) => (entry.factKey ? [entry.factKey] : []))),
    findExactPrecious(env, input.namespace, preciousEntries.map((entry) => entry.content)),
    findPendingImported(env, input.namespace, memoryEntries.map((entry) => entry.content)),
    journalEntries.length > 0
      ? findJournalKeys(env, input.namespace, journalEntries.map(journalDate))
      : Promise.resolve(new Set<string>())
  ]);

  const writtenJournal = new Set<string>();
  const push = (item: EntryImportItem) => {
    counts[item.action] += 1;
    items.push(item);
  };

  for (const [offset, entry] of entries.entries()) {
    const index = start + offset;
    try {
      const createdAt = entryCreatedAt(entry);

      if (entry.kind === "precious") {
        if (exactPrecious.has(entry.content)) {
          push({ index, action: "duplicate" });
          continue;
        }
        const row = await createPrecious(env.DB, {
          namespace: input.namespace,
          content: entry.content,
          source: ENTRY_IMPORT_SOURCE,
          createdAt
        });
        exactPrecious.add(entry.content);
        push({ index, action: "precious", memory_id: row.id });
        continue;
      }

      if (entry.kind === "journal") {
        const entryDate = journalDate(entry);
        // 库里原有的按空白归一化比 (md 留不住行首行尾空白)；这次请求里刚写的只比原文，
        // 同一天两条只差换行的手记 (诗行、清单) 是两条，不能互相挡掉。
        const written = `${entryDate}\n${entry.content}`;
        if (exactJournal.has(journalDedupKey(entryDate, entry.content)) || writtenJournal.has(written)) {
          push({ index, action: "duplicate" });
          continue;
        }
        const { entry: row } = await writeJournalEntry(env.DB, {
          namespace: input.namespace,
          content: entry.content,
          entryDate,
          source: ENTRY_IMPORT_SOURCE,
          createdAt
        });
        writtenJournal.add(written);
        push({ index, action: "journal", memory_id: row.id });
        continue;
      }

      const type = entry.type ?? "fact";
      // key 被世界知识占着：当作没带 key 的条目处理 (判重看正文和相似度，写入用生成的 key)。
      const ownKey = entry.factKey && !worldKeys.has(entry.factKey) ? entry.factKey : undefined;
      const keyed = ownKey ? byKey.get(ownKey) ?? null : null;

      // 同 key 的那条正文一样：什么都不用做。
      if (keyed && keyed.content.trim() === entry.content.trim()) {
        push({ index, action: "unchanged", memory_id: keyed.id });
        continue;
      }
      // 没带 key、库里有一字不差的：跳过。
      const sameId = exact.get(entry.content);
      if (!ownKey && sameId) {
        push({ index, action: "duplicate", memory_id: sameId });
        continue;
      }
      // 一样的正文已经在审核页等着：不重复排。
      const waiting = pending.get(entry.content);
      if (waiting) {
        push({ index, action: "queued", candidate_id: waiting });
        continue;
      }

      // 没带 key 时看看库里有没有很像的：有就不硬写，交给人定 (审核页会把两条并排给看)。
      let similarId: string | null = null;
      if (!keyed && !sameId) {
        const hit = await findSimilarActiveMemory(env, { namespace: input.namespace, content: entry.content });
        similarId = hit?.memory.id ?? null;
      }

      if (input.mode === "review" || (!ownKey && similarId)) {
        const { candidate } = await createImportCandidate(env.DB, {
          namespace: input.namespace,
          importId: input.importId,
          source: "import_entries",
          type,
          content: entry.content,
          factKey: ownKey,
          confidence: entry.confidence ?? 0.8,
          importance: entry.importance ?? 0.6,
          tags: entry.tags,
          sourceMessageIds: [],
          targetMemoryId: keyed?.id ?? similarId ?? sameId ?? null,
          decisionNote: similarId && !keyed ? `import: similar to ${similarId}` : null,
          day: entry.date ?? (createdAt ? createdAt.slice(0, 10) : null)
        });
        pending.set(entry.content, candidate.id);
        push({ index, action: "queued", candidate_id: candidate.id, target_memory_id: keyed?.id ?? similarId ?? sameId ?? undefined });
        continue;
      }

      const factKey = ownKey ?? (await generatedImportFactKey(type, entry.content));
      const result = await upsertMemoryByFactKey(env, {
        namespace: input.namespace,
        factKey,
        type,
        content: entry.content,
        importance: entry.importance ?? 0.6,
        confidence: entry.confidence ?? 0.8,
        tags: entry.tags,
        source: ENTRY_IMPORT_SOURCE,
        provenance: importOrigin,
        sourceMessageIds: [],
        createdAt,
        pinned: entry.pinned
      });
      exact.set(entry.content, result.id);
      byKey.set(factKey, { id: result.id, content: entry.content });
      push({ index, action: result.created ? "created" : "updated", memory_id: result.id });
    } catch (error) {
      console.error("memory import: entry failed", { namespace: input.namespace, index, error });
      push({ index, action: "failed", error: error instanceof Error ? error.message : String(error) });
    }
  }

  return { counts, items };
}
