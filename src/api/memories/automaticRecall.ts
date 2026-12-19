import { allowedIdentities, identityNamespace, loadConfig, type Identity } from "../../gateway/config";
import { recallForHumanTurn, recordMemoryInjection } from "../../gateway/handler";
import { classifyTurn } from "../../gateway/protocol";
import { isV2Enabled } from "../../memory/v2/recall";
import type { AuthResult, Env } from "../../types";
import { newId } from "../../utils/ids";
import { json, openAiError } from "../../utils/json";
import { isRecord, readString, resolveNamespace } from "../../utils/request";

/** A box sends its own chat and records it separately. This endpoint only builds the gateway's recall block. */
export async function automaticRecall(env: Env, auth: AuthResult, ctx: ExecutionContext, body: Record<string, unknown>) {
  const query = readString(body.query);
  if (!query) return openAiError("query is required", 400);
  const namespace = resolveNamespace(auth.profile, body.namespace);
  if (body.namespace !== undefined && readString(body.namespace) !== namespace) {
    return openAiError("This key cannot use the requested namespace", 409, "namespace_mismatch");
  }
  const slug = readString(body.identity);
  if (body.identity !== undefined && !slug) return openAiError("Invalid identity", 400);
  const history = body.history ?? [];
  if (!Array.isArray(history) || history.length > 24 || !history.every(m => isRecord(m)
    && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.length <= 12000)
    || history.reduce((n, m) => n + m.content.length, 0) > 12000) {
    return openAiError("history must contain up to 24 user or assistant text messages totaling at most 12000 characters", 400);
  }
  const reply = (patch: string, recallId: string | null = null) =>
    json({ patch, recall_id: recallId, meta: { namespace, backend: "auto-recall" } }, { headers: { "cache-control": "no-store" } });
  if (!isV2Enabled(env)) return reply("");

  let identities: Identity[];
  try {
    identities = allowedIdentities(await loadConfig(env), auth);
  } catch {
    return openAiError("Gateway configuration unavailable", 503);
  }
  const configured = slug ? identities.find(i => i.slug === slug) : identities[0];
  if (slug && !configured) return openAiError("Identity unavailable for this key", 403);
  if (configured && identityNamespace(configured) !== namespace) {
    return openAiError("Identity and requested namespace differ", 409, "namespace_mismatch");
  }
  // Memory-only connections have no gateway identity. They can read only
  // their resolved REST space, never a caller-supplied readNamespaces list.
  const identity = configured ?? { slug: "@memory", namespace, keys: [auth.keyName], models: [] };
  const chat = { messages: [...history, { role: "user", content: query }] };
  const turn = classifyTurn(chat, "messages", { filterCode: identity.codingFilter !== false });
  if (turn.kind !== "human") return reply("");
  const recallId = newId("rcl");
  try {
    const result = await recallForHumanTurn(env, ctx, identity, "messages", chat, turn, {
      recallId, turnId: recallId, awaitReceipt: true, keepInContext: true
    });
    await recordMemoryInjection(env, recallId, result.memories)
      .catch(() => console.error("automatic recall accounting failed"));
    return reply(result.text, recallId);
  } catch {
    return openAiError("Automatic recall unavailable", 503);
  }
}
