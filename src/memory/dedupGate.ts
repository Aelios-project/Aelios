import { isWorldKnowledge } from "./canonicalTypes";
import { isExplicitMemory } from "./provenance";
import { getMemoryById } from "../db/memories";
import type { Env, MemoryApiRecord } from "../types";
import { readNumber } from "../utils/request";
import { searchVectorMemories } from "./vectorStore";

export interface SimilarHit {
  memory: MemoryApiRecord;
  score: number;
  explicitlyWritten: boolean;
}

export async function findSimilarActiveMemory(
  env: Env,
  // worldKnowledge：要写的是不是世界知识。判重不跨类别，只和同一类比 (导入只写 8 类，默认 false)。
  input: { namespace: string; content: string; excludeIds?: string[]; worldKnowledge?: boolean }
): Promise<SimilarHit | null> {
  try {
    const threshold = readNumber(env.DEDUP_COSINE, 0.85);
    const exclude = new Set(input.excludeIds ?? []);
    const hits = await searchVectorMemories(env, {
      namespace: input.namespace,
      query: input.content,
      topK: 5
    });

    let best: SimilarHit | null = null;
    for (const memory of hits) {
      if (exclude.has(memory.id)) continue;
      const score = memory.score ?? 0;
      if (score < threshold) continue;
      const d1Row = await getMemoryById(env.DB, { namespace: input.namespace, id: memory.id });
      if (!d1Row || d1Row.status !== "active" || d1Row.version_status === "superseded") continue;
      if (isWorldKnowledge(d1Row) !== Boolean(input.worldKnowledge)) continue;
      if (!best || score > best.score) {
        best = { memory, score, explicitlyWritten: isExplicitMemory(d1Row) };
      }
    }
    return best;
  } catch (error) {
    console.warn("dedup_gate: search failed (fail-open)", {
      reason: error instanceof Error ? error.message : String(error)
    });
    return null;
  }
}
