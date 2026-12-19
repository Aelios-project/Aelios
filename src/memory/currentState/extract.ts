import { listActiveFactKeys } from "../../db/v2";
import type { Env, MessageRecord } from "../../types";
import { extractDreamMemoriesFromMessages } from "../dreamExtract";
import type { ExtractedMemory } from "../extract";
import { isExplicitDecisionText } from "./decisionCues";

export const DECISION_FORMAT =
  'For an explicit user decision, include decision: {"scope_key":"user/project/property","value":"exact choice from the message"}, along with type="decision", attributed_role="user", evidence_quote, and source_message_ids. Reuse the same scope_key for the same project and choice being decided, even if the value changes or returns to an earlier one. Cite the latest message explicitly confirming the choice. Never treat musing, questions, quotes, or roleplay as a decision.';

export async function extractDecisionFallback(
  env: Env,
  input: {
    namespace: string;
    messages: MessageRecord[];
    candidates: ExtractedMemory[];
    deadlineAt: number;
  }
) {
  const keys = (await listActiveFactKeys(env.DB, { namespace: input.namespace }))
    .filter((key) => key.startsWith("decision:user/"));
  const covered = new Set(
    input.candidates
      .filter((candidate) => candidate.decision)
      .flatMap((candidate) => candidate.source_message_ids)
  );
  const message = input.messages.find(
    (entry) => entry.role === "user" && !covered.has(entry.id) && isExplicitDecisionText(entry.content)
  );
  if (!message || Date.now() >= input.deadlineAt) return [];
  const result = await extractDreamMemoriesFromMessages(env, {
    namespace: input.namespace,
    messages: [message],
    diaryBackground: false,
    // 只复查这条消息是不是显式决定；手写记忆不进决定记录，「已写过别再提」会让决定的当前状态不更新。
    handWrittenContext: false,
    deadlineAt: input.deadlineAt,
    decisionInstructions: `Re-check only whether this single message states an explicit user decision.\n${DECISION_FORMAT}\nExisting scopes: ${keys.join(", ")}`
  });
  return result.memories.filter((candidate) => candidate.decision);
}
