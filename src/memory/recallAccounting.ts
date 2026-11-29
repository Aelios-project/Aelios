import { markMemoriesInjected } from "../db/v2";
import type { Env } from "../types";
import { newId } from "../utils/ids";
import type { RecallResult } from "./v2/recall";

/** Explicit recalls hand their hits straight to the model, so each call counts as one injection. */
export async function markRecallDelivered(env: Env, namespace: string, result: RecallResult): Promise<void> {
  const ids = result.hits.filter(hit => hit.source_layer === "memory").map(hit => hit.id);
  if (ids.length) await markMemoriesInjected(env.DB, { namespace, ids, turnId: newId("rcl") });
}
