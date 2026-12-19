// 自动整理能不能提议改写 / 归档某条已有记忆。夜里 Dream 生成 dream_update / dream_delete 前、
// 白天滚动整理挑更新目标时、夜审处理这类提议时，都用这一个判断，免得三处各写一份慢慢走样。
// 受保护的不动：置顶、手写 (isHandWrittenForTidying)、决定记录；不存在或已不是 active 的也没东西可改。
// 世界知识只许自动归档，不许自动改写：它的内容只由它自己的通道 (搜网学习重新写入) 更新。
// 人在审核页手动批准、在记忆页手动改、remember 带 replaces 显式替换都不走这里。

import { isHandAuthorSource } from "../db/v2/memories";
import { isWorldKnowledge } from "./canonicalTypes";
import { isScopedDecisionRecord } from "./currentState/store";
import { isExplicitMemory, type MemoryProvenance } from "./provenance";

/**
 * 自动整理眼里的「手写记忆」：规则跟着类别走，不跟着写入通道走。世界知识 (isWorldKnowledge) 哪怕是
 * MCP remember 写进来的也不算手写，按世界知识的规矩处理 (置顶照样挡，在 autoRewriteBlock 里)。
 * 其他类型和以前一模一样：看来源、署名和 provenance (isExplicitMemory)；handSources 时 manual / api 这些
 * 亲手来源也算 (记忆写入的判重改写、陌生操作审核一直这样算)。
 */
export function isHandWrittenForTidying(
  row: { type?: string | null; source?: string | null; authored_by?: string | null; provenance?: string | MemoryProvenance | null },
  options: { handSources?: boolean } = {}
): boolean {
  if (isWorldKnowledge(row)) return false;
  return isExplicitMemory(row) || Boolean(options.handSources && isHandAuthorSource(row.source));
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
  if (isHandWrittenForTidying(target)) return "target_explicit";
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
