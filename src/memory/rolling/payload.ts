import type { Env, MemoryApiRecord } from "../../types";
import { fetchMemoriesWithLifecycleByIds } from "../../db/memories";
import { readStringArray } from "../../utils/parse";
import { isScopedDecisionRecord } from "../currentState/store";
import { isWorldKnowledge, WORLD_FACT_TYPE } from "../canonicalTypes";
import { handWrittenSql, isHandWrittenMemory } from "../rewriteGuard";
import { toMemoryApiRecord } from "../search";
import type { RollingState } from "./state";
import type { InboxMessage } from "./window";

export interface RollingRecallHit {
  id: string;
  revision: string;
  hit_count: number;
  content: string;
  status: string;
  version_status: string;
  relation: "seen_only";
  protected: boolean;
}

export interface RollingExplicitWrite {
  id: string;
  content: string;
  /** 只在世界知识上出现 (world_fact)，让模型分得清。 */
  type?: string;
  claimed_author?: string;
  source_message_ids: string[];
}

export interface RollingPacket {
  window: { key: string; from_seq: number; to_seq: number };
  rolling_state: RollingState;
  messages: InboxMessage[];
  recall_hits: RollingRecallHit[];
  explicit_writes: RollingExplicitWrite[];
}

export function windowTimes(messages: InboxMessage[]): { start: string; end: string } | null {
  const times = messages.map((message) => Date.parse(message.created_at)).filter(Number.isFinite);
  if (!times.length) return null;
  return {
    start: new Date(Math.min(...times)).toISOString(),
    end: new Date(Math.max(...times)).toISOString()
  };
}

export async function rollingRecallHits(
  env: Env,
  namespace: string,
  messages: InboxMessage[],
): Promise<RollingRecallHit[]> {
  const range = windowTimes(messages);
  if (!range) return [];
  const end = new Date(Date.parse(range.end) + 120_000).toISOString();
  const events = await env.DB.prepare(`SELECT payload_json FROM memory_events
    WHERE namespace=? AND event_type='recall_explain' AND created_at>=? AND created_at<=?
    ORDER BY created_at DESC LIMIT 256`)
    .bind(namespace, range.start, end)
    .all<{ payload_json: string }>();
  const counts = new Map<string, number>();
  for (const event of events.results) {
    try {
      const payload = JSON.parse(event.payload_json) as { items?: Array<{ id?: unknown; namespace?: unknown; kind?: unknown }> };
      const seen = new Set<string>();
      for (const item of payload.items ?? []) {
        if (typeof item?.id === "string" && item.namespace === namespace && item.kind !== "notebook" && !seen.has(item.id)) {
          seen.add(item.id);
          counts.set(item.id, (counts.get(item.id) ?? 0) + 1);
        }
      }
    } catch {
      // An old audit row is optional context, never a new fact.
    }
  }
  const ids = [...counts.keys()].slice(0, 24);
  if (!ids.length) return [];
  const rows = await fetchMemoriesWithLifecycleByIds(env.DB, { namespace, ids });
  const rowsById = new Map(rows.map((row) => [row.record.id, row]));
  return ids.flatMap((id): RollingRecallHit[] => {
    const row = rowsById.get(id);
    if (!row) return [];
    const { record, lifecycle } = row;
    const memory: MemoryApiRecord = toMemoryApiRecord(record, undefined, lifecycle);
    return [{
      id: memory.id,
      revision: memory.updated_at ?? memory.created_at ?? "",
      hit_count: counts.get(memory.id) ?? 0,
      content: Array.from(memory.content).slice(0, 160).join(""),
      status: memory.status,
      version_status: memory.version_status ?? "current",
      relation: "seen_only",
      // 世界知识不能当白天整理的改写目标 (批准后类型会变成普通类型)；陌生操作仍带着它交给 Clef，只许归档。
      protected: isHandWrittenMemory(record) || isScopedDecisionRecord(record) || isWorldKnowledge(record),
    }];
  }).slice(0, 8);
}

// 窗口里刚写进的记忆：给白天整理去重 (「已经写过，别再提」)。世界知识和其他显式写入名额各算各的：
// 住户一回合搜网最多写 3 条世界知识，混在一个 LIMIT 5 里会把真正的手写挤掉；分开取又不丢掉世界知识，
// 免得搜网内容出现在对话里时整理再提一条普通记忆 (判重不跨类别，会存成两份)。
// 世界知识最多 5 条：默认窗口 10 条消息 (约 5 个回合，可能不止一回合搜过网，每回合最多学 3 条)；
// 每条截到 300 字，最多给 prompt 加约 1500 字，窗口原文默认上限 8000 字。
const EXPLICIT_WRITE_LIMIT = 5;
const WORLD_FACT_WRITE_LIMIT = 5;

export async function rollingExplicitWrites(
  env: Env,
  namespace: string,
  messages: InboxMessage[],
): Promise<RollingExplicitWrite[]> {
  const range = windowTimes(messages);
  if (!range) return [];
  const end = new Date(Date.parse(range.end) + 120_000).toISOString();
  // 非世界知识按手写记忆的同一口径 (handWrittenSql：署名、亲手来源、explicit provenance 任一)，
  // 记忆页新建 (manual)、只带署名的也算；世界知识照旧只取显式写入的 (搜网学到的)。
  const query = (world: boolean, limit: number) => env.DB.prepare(`SELECT id,type,content,provenance,source_message_ids FROM memories
    WHERE namespace=? AND created_at>=? AND created_at<=? AND status='active'
      AND ${world ? `type = ? AND json_valid(provenance)
      AND json_extract(provenance,'$.creation_mode') IN ('agent_explicit','user_explicit')` : `type <> ? AND ${handWrittenSql()}`}
    ORDER BY created_at DESC LIMIT ?`)
    .bind(namespace, range.start, end, WORLD_FACT_TYPE, limit)
    .all<{ id: string; type: string; content: string; provenance: string | null; source_message_ids: string | null }>();
  const [own, world] = await Promise.all([query(false, EXPLICIT_WRITE_LIMIT), query(true, WORLD_FACT_WRITE_LIMIT)]);
  return [...own.results, ...world.results].map((row) => {
    let origin: { claimed_author?: unknown } | null = null;
    let sources: string[] = [];
    try {
      origin = JSON.parse(row.provenance ?? "null") as { claimed_author?: unknown } | null;
      sources = readStringArray(JSON.parse(row.source_message_ids ?? "[]"));
    } catch {
      // Preserve the record even if an old provenance value is malformed.
    }
    return {
      id: row.id,
      content: Array.from(row.content).slice(0, 300).join(""),
      source_message_ids: sources.slice(0, 8),
      ...(isWorldKnowledge(row) ? { type: WORLD_FACT_TYPE } : {}),
      ...(typeof origin?.claimed_author === "string" ? { claimed_author: origin.claimed_author } : {})
    };
  });
}
