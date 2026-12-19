// 自动整理能不能提议改写 / 归档某条已有记忆。夜里 Dream 生成 dream_update / dream_delete 前、
// 白天滚动整理挑更新目标时、夜审处理这类提议时，都用这一个判断，免得三处各写一份慢慢走样。
// 受保护的不动：置顶、手写 (isExplicitMemory)、决定记录；不存在或已不是 active 的也没东西可改。
// 人在审核页手动批准不走这里。

import { isScopedDecisionRecord } from "./currentState/store";
import { isExplicitMemory, type MemoryProvenance } from "./provenance";

export interface RewriteTarget {
  status: string;
  pinned?: boolean | number | null;
  source: string | null;
  authored_by?: string | null;
  provenance?: string | MemoryProvenance | null;
  type: string;
  fact_key?: string | null;
}

export type RewriteBlock = "target_missing" | "target_inactive" | "target_pinned" | "target_explicit" | "target_decision_record";

export function autoRewriteBlock(target: RewriteTarget | null | undefined): RewriteBlock | null {
  if (!target) return "target_missing";
  if (target.status !== "active") return "target_inactive";
  if (target.pinned) return "target_pinned";
  if (isExplicitMemory(target)) return "target_explicit";
  if (isScopedDecisionRecord(target)) return "target_decision_record";
  return null;
}

/** 说明为什么不能自动改它；夜审丢提议、撤回被拒时拼进提示。 */
export const REWRITE_BLOCK_REASONS: Record<RewriteBlock, string> = {
  target_missing: "要改的那条记忆已经不在了",
  target_inactive: "要改的那条记忆已经归档或被新版本替换",
  target_pinned: "要改的那条记忆是置顶的，自动整理不改置顶记忆",
  target_explicit: "要改的那条记忆是手写的，自动整理不改手写记忆",
  target_decision_record: "要改的那条记忆是决定记录，自动整理不改决定记录"
};
