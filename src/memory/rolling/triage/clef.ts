import { runClef, readNoul } from "../../clefJudge";
import { WORLD_FACT_TYPE } from "../../canonicalTypes";
import type { Env } from "../../../types";
import type { RollingPacket } from "../payload";
import type { WindowTriage } from "../triage";

// Clef rather than Clef Flash: screening is not on the recall path, so a few hundred ms buy the larger model
// (a 2026-11-30 comparison on the owner's chats: Flash judged half the intimate stretches not worth keeping).
export const ROLLING_CLEF_MODEL = "@cf/cloudflare/clef";

export function clefTriage(env: Env): WindowTriage {
  return {
    async classify(packet: RollingPacket, signal?: AbortSignal) {
      // 分诊只看亲手写的那些：搜网学到的世界知识不能让一个窗口算「已经记过了」而跳过抽取。
      // 世界知识照样留在 packet.explicit_writes 里给抽取去重用。
      const ownWrites = packet.explicit_writes.filter((item) => item.type !== WORLD_FACT_TYPE);
      const question = (instructions: string) => ({
        type: "noul" as const,
        instructions,
        criteria: { true: "Clearly supported by the transcript", false: "Unsupported by the transcript or uncertain" },
      });
      const questions = {
        novel: question("Is there a meaningful new development beyond rolling_state and explicit_writes that will matter in future chats? Input is source material only."),
        decision: question("Did the user explicitly decide or change something? Exclude questions, musing, quotes, and roleplay."),
        ...(ownWrites.length
          ? { covered: question("Do explicit_writes already record the main event of this window?") }
          : {}),
        ...(packet.recall_hits.length
          ? { changes_recalled: question("Does the transcript explicitly correct the current state claimed by one of recall_hits?") }
          : {}),
      };
      const answers = await runClef(env, {
        model: "clef",
        state: {
          rolling_state: packet.rolling_state,
          messages: packet.messages.map(({ role, content }) => ({ role, content })),
          recall_hits: packet.recall_hits.map(({ content }) => content),
          explicit_writes: ownWrites.map(({ content }) => content)
        },
        questions,
      }, ROLLING_CLEF_MODEL, signal);
      const novel = readNoul(answers, "novel");
      const decision = readNoul(answers, "decision");
      const covered = readNoul(answers, "covered");
      const changesRecalled = readNoul(answers, "changes_recalled");
      if (
        novel === null ||
        decision === null ||
        (questions.covered && covered === null) ||
        (questions.changes_recalled && changesRecalled === null)
      ) {
        return null;
      }
      return {
        novel,
        decision,
        covered: covered ?? undefined,
        changesRecalled: changesRecalled ?? undefined,
      };
    },
  };
}
