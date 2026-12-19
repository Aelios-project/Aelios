// 自动整理能不能提议改写 / 归档某条已有记忆。夜里 Dream 生成 dream_update / dream_delete 前、
// 白天滚动整理挑更新目标时、夜审处理这类提议时，都用这一个判断，免得三处各写一份慢慢走样。
// 受保护的不动：置顶、手写 (isHandWrittenMemory)、决定记录；不存在或已不是 active 的也没东西可改。
// 世界知识只许自动归档，不许自动改写：它的内容只由它自己的通道 (搜网学习重新写入) 更新。
// 人在审核页手动批准、在记忆页手动改、remember 带 replaces 显式替换都不走这里。

import { HAND_AUTHOR_SOURCE_LIST, isHandAuthorSource } from "../db/v2/memories";
import { isWorldKnowledge, WORLD_FACT_TYPE } from "./canonicalTypes";
import { isScopedDecisionRecord } from "./currentState/store";
import { isExplicitMemory, type MemoryProvenance } from "./provenance";

/** provenance.creation_mode 取这些值的记忆算亲手写的 (和 isExplicitMemory 同一份)。 */
const HAND_WRITTEN_CREATION_MODES = ["agent_explicit", "user_explicit"] as const;

/**
 * 「手写记忆」：规则跟着类别走，不跟着写入通道走。世界知识 (isWorldKnowledge) 哪怕是 MCP remember
 * 写进来的也不算手写，按世界知识的规矩处理。其他类型满足任一就算手写：带署名 (authored_by)、
 * 来源是亲手来源 (isHandAuthorSource：mcp / manual / api / remember_now)、
 * provenance.creation_mode 是 agent_explicit / user_explicit (isExplicitMemory)。
 * 自动整理 (Dream、白天整理、夜审、写入判重)、过期和硬删、月度回顾都只认这一个口径；
 * SQL 里用 handWrittenSql，同一份来源和 creation_mode 列表拼出来，tests 里逐条对照。
 */
export function isHandWrittenMemory(
  row: { type?: string | null; source?: string | null; authored_by?: string | null; provenance?: string | MemoryProvenance | null }
): boolean {
  if (isWorldKnowledge(row)) return false;
  return isExplicitMemory(row) || isHandAuthorSource(row.source);
}

/**
 * isHandWrittenMemory 的 SQL 版本：返回一个布尔条件，alias 是 memories 表的别名 (不带点；空串表示不加前缀)。
 * 只用常量拼接，不带用户输入。每一项都 COALESCE 过，结果只会是 0 / 1、不会是 NULL (NOT 之后也不会把行漏掉)。
 * provenance 不是合法 JSON 时按「不是 explicit」算 (库里有 json_valid 约束，TS 版遇到会抛异常)。
 */
export function handWrittenSql(alias = ""): string {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  const list = (values: readonly string[]) => values.map(value => `'${value}'`).join(", ");
  return `(COALESCE(${col("type")}, '') <> '${WORLD_FACT_TYPE}' AND (` +
    `COALESCE(${col("authored_by")}, '') <> ''` +
    ` OR COALESCE(${col("source")}, '') IN (${list(HAND_AUTHOR_SOURCE_LIST)})` +
    // 嵌套 CASE，不靠 AND 的求值顺序：非法 JSON 不会走到 json_type / json_extract。
    ` OR COALESCE(CASE WHEN json_valid(${col("provenance")}) THEN CASE WHEN json_type(${col("provenance")}) = 'object'` +
    ` THEN json_extract(${col("provenance")}, '$.creation_mode') END END, '') IN (${list(HAND_WRITTEN_CREATION_MODES)})))`;
}

export interface RewriteTarget {
  status: string;
  pinned?: boolean | number | null;
  source: string | null;
  authored_by?: string | null;
  provenance?: string | MemoryProvenance | null;
  type: string;
  fact_key?: string | null;
}

export type RewriteBlock =
  | "target_missing" | "target_inactive" | "target_pinned" | "target_explicit" | "target_decision_record" | "target_world_fact";

/** 自动整理要对这条记忆做的事：update 改写 (dream_update / 白天整理的 update)，archive 归档 (dream_delete)。 */
export type AutoRewriteOp = "update" | "archive";

export function autoRewriteBlock(target: RewriteTarget | null | undefined, op: AutoRewriteOp): RewriteBlock | null {
  if (!target) return "target_missing";
  if (target.status !== "active") return "target_inactive";
  if (target.pinned) return "target_pinned";
  if (isHandWrittenMemory(target)) return "target_explicit";
  if (isScopedDecisionRecord(target)) return "target_decision_record";
  if (op === "update" && isWorldKnowledge(target)) return "target_world_fact";
  return null;
}

/** 说明为什么不能自动改它；夜审丢提议、撤回被拒时拼进提示。 */
export const REWRITE_BLOCK_REASONS: Record<RewriteBlock, string> = {
  target_missing: "要改的那条记忆已经不在了",
  target_inactive: "要改的那条记忆已经归档或被新版本替换",
  target_pinned: "要改的那条记忆是置顶的，自动整理不改置顶记忆",
  target_explicit: "要改的那条记忆是手写的，自动整理不改手写记忆",
  target_decision_record: "要改的那条记忆是决定记录，自动整理不改决定记录",
  target_world_fact: "要改的那条记忆是世界知识，自动整理只归档世界知识、不改写它"
};
