import type { Env, MemoryApiRecord } from "../types";
import { cleanMessageText } from "../utils/sanitize";

const DEFAULT_WORKERS_AI_RERANKER_MODEL = "workers-ai/@cf/baai/bge-reranker-base";

export interface MemoryFilterMeta {
  status: "disabled" | "success" | "error" | "empty";
  provider: "workers-ai";
  model: string;
  raw_count: number;
  candidate_count: number;
  output_count: number;
  reason?: string;
  reranker_status?: "disabled" | "success" | "error";
  reranker_model?: string;
  reranker_count?: number;
  reranker_reason?: string;
  fallback_used?: boolean;
}

function isEnabled(env: Env): boolean {
  return env.ENABLE_MEMORY_FILTER !== "false";
}

function isRerankerEnabled(env: Env): boolean {
  return env.ENABLE_MEMORY_RERANKER !== "false";
}

function getRerankerModel(env: Env): string {
  return env.MEMORY_RERANKER_MODEL || DEFAULT_WORKERS_AI_RERANKER_MODEL;
}

function workersAiModelName(model: string): string | null {
  const normalized = model.trim();
  if (normalized.startsWith("workers-ai/")) return normalized.slice("workers-ai/".length);
  if (normalized.startsWith("worker/")) return normalized.slice("worker/".length);
  if (normalized.startsWith("@cf/")) return normalized;
  return null;
}

function getWorkersAiRerankerModel(env: Env): string | null {
  return workersAiModelName(getRerankerModel(env));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function getMaxCandidates(env: Env): number {
  const value = Number(env.MEMORY_FILTER_MAX_CANDIDATES || 12);
  return Number.isFinite(value) ? clamp(Math.floor(value), 1, 50) : 12;
}

function getMaxOutput(env: Env): number {
  const value = Number(env.MEMORY_FILTER_MAX_OUTPUT ?? 2);
  return Number.isFinite(value) ? clamp(Math.floor(value), 0, 20) : 2;
}

function resolveMaxOutput(env: Env, override?: number): number {
  if (typeof override === "number" && Number.isFinite(override)) {
    return clamp(Math.floor(override), 0, 100);
  }
  return getMaxOutput(env);
}

function getMaxContentChars(env: Env): number {
  const value = Number(env.MEMORY_FILTER_MAX_CONTENT_CHARS || 240);
  return Number.isFinite(value) ? clamp(Math.floor(value), 80, 3000) : 240;
}

export function recallInjectionBudget(env: Env): { maxItems: number; maxChars: number } {
  return { maxItems: getMaxOutput(env), maxChars: getMaxContentChars(env) };
}

function getFilterMinScore(env: Env): number {
  const value = Number(env.MEMORY_FILTER_MIN_SCORE || env.MEMORY_MIN_SCORE || 0.1);
  return Number.isFinite(value) ? clamp(value, 0, 1) : 0.1;
}

function truncateText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars).trim()}...` : text;
}

function normalizeForDedupe(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[，,。.!！?？；;：:“”"'`、\[\]【】（）()<>《》]/g, "");
}

function prepareCandidates(env: Env, memories: MemoryApiRecord[], priorityIds?: Set<string>): MemoryApiRecord[] {
  const minScore = getFilterMinScore(env);
  const eligible = memories.flatMap((memory): MemoryApiRecord[] => {
    const content = cleanMessageText(memory.content);
    if (!content) return [];
    if (!priorityIds?.has(memory.id) && !memory.pinned && typeof memory.score === "number" && memory.score < minScore) return [];
    return [{ ...memory, content }];
  });
  // Keep incoming hybrid/RRF order. Channel scores are not comparable, so do
  // not re-sort by score here. Pinned notes still go first.
  const ordered = [...eligible.filter((memory) => memory.pinned), ...eligible.filter((memory) => !memory.pinned)];

  if (priorityIds?.size) {
    // Preserve a regular candidate even with a one-context reranker.
    // Other slots can still rescue low-ranked names before truncation.
    const firstRegular = ordered.find(memory => !priorityIds.has(memory.id));
    const priority = (memory: MemoryApiRecord) => memory === firstRegular ? 2 : Number(priorityIds.has(memory.id));
    ordered.sort((a, b) => priority(b) - priority(a));
  }
  const seenIds = new Set<string>();
  const seenContent = new Set<string>();
  const result: MemoryApiRecord[] = [];

  for (const memory of ordered) {
    const normalized = normalizeForDedupe(memory.content);
    if (!normalized || seenIds.has(memory.id) || seenContent.has(normalized)) continue;
    seenIds.add(memory.id);
    seenContent.add(normalized);
    result.push(memory);
    if (result.length >= getMaxCandidates(env)) break;
  }

  return result;
}

function readRerankerResponse(value: unknown): Array<{ id: number; score: number }> | null {
  if (!value || typeof value !== "object") return null;
  const object = value as { response?: unknown; result?: unknown; data?: unknown };
  const rows = Array.isArray(object.response)
    ? object.response
    : Array.isArray(object.result)
      ? object.result
      : Array.isArray(object.data)
        ? object.data
        : null;
  if (!rows) return null;

  const result: Array<{ id: number; score: number }> = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const item = row as { id?: unknown; index?: unknown; score?: unknown };
    const id = typeof item.id === "number" ? item.id : typeof item.index === "number" ? item.index : Number.NaN;
    const score = typeof item.score === "number" ? item.score : Number.NaN;
    if (Number.isInteger(id) && Number.isFinite(score)) result.push({ id, score });
  }

  return result.length > 0 ? result : null;
}

async function rerankMemories(
  env: Env,
  input: { query: string; memories: MemoryApiRecord[]; topK: number; maxContentChars: number }
): Promise<{
  data: MemoryApiRecord[];
  status: "disabled" | "success" | "error";
  model: string;
  reason?: string;
}> {
  const model = getRerankerModel(env);
  const workersAiModel = getWorkersAiRerankerModel(env);

  if (!isRerankerEnabled(env)) {
    return {
      data: input.memories.slice(0, input.topK),
      status: "disabled",
      model,
      reason: "reranker_disabled"
    };
  }

  if (!env.AI || !workersAiModel) {
    return {
      data: input.memories.slice(0, input.topK),
      status: "disabled",
      model,
      reason: !env.AI ? "missing_workers_ai_binding" : "unsupported_reranker_provider"
    };
  }

  try {
    const output = await env.AI.run(workersAiModel, {
      query: input.query,
      top_k: input.topK,
      contexts: input.memories.map((memory) => ({
        text: truncateText(memory.content, input.maxContentChars)
      }))
    });
    const rows = readRerankerResponse(output);
    if (!rows) {
      return {
        data: [],
        status: "error",
        model,
        reason: "invalid_reranker_output"
      };
    }

    const used = new Set<number>();
    const reranked: MemoryApiRecord[] = [];
    for (const row of rows.sort((a, b) => b.score - a.score)) {
      if (used.has(row.id)) continue;
      const memory = input.memories[row.id];
      if (!memory) continue;
      used.add(row.id);
      reranked.push({ ...memory, score: row.score });
      if (reranked.length >= input.topK) break;
    }

    return {
      data: reranked,
      status: reranked.length > 0 ? "success" : "error",
      model,
      ...(reranked.length > 0 ? {} : { reason: "empty_reranker_output" })
    };
  } catch (error) {
    console.error("memory reranker failed", error);
    return {
      data: [],
      status: "error",
      model,
      reason: error instanceof Error && error.message ? error.message : "reranker_error"
    };
  }
}

export async function filterAndCompressMemories(
  env: Env,
  input: { query: string; memories: MemoryApiRecord[]; maxOutput?: number; priorityIds?: Set<string> }
): Promise<MemoryApiRecord[]> {
  const result = await filterAndCompressMemoriesWithMeta(env, input);
  return result.data;
}

function buildFailOpenResult(
  reranked: { data: MemoryApiRecord[]; status: "disabled" | "success" | "error"; model: string; reason?: string },
  maxOutput: number,
  errorMeta: MemoryFilterMeta
): { data: MemoryApiRecord[]; meta: MemoryFilterMeta } {
  const fallbackData = reranked.data.slice(0, maxOutput);
  return {
    data: fallbackData,
    meta: { ...errorMeta, output_count: fallbackData.length, fallback_used: true }
  };
}

export async function filterAndCompressMemoriesWithMeta(
  env: Env,
  input: { query: string; memories: MemoryApiRecord[]; maxOutput?: number; priorityIds?: Set<string> }
): Promise<{ data: MemoryApiRecord[]; meta: MemoryFilterMeta }> {
  const query = input.query.trim();
  const model = getRerankerModel(env);
  const baseMeta = {
    provider: "workers-ai" as const,
    model,
    raw_count: input.memories.length,
    candidate_count: 0,
    output_count: input.memories.length
  };

  if (!isEnabled(env) || !query) {
    return {
      data: input.memories,
      meta: {
        ...baseMeta,
        status: "disabled",
        reason: !query ? "empty_query" : "filter_disabled"
      }
    };
  }

  const maxOutput = resolveMaxOutput(env, input.maxOutput);
  if (maxOutput === 0) {
    return {
      data: [],
      meta: {
        ...baseMeta,
        status: "empty",
        candidate_count: 0,
        output_count: 0,
        reason: "max_output_zero"
      }
    };
  }
  const candidates = prepareCandidates(env, input.memories, input.priorityIds);
  if (candidates.length === 0) {
    return {
      data: [],
      meta: {
        ...baseMeta,
        status: "empty",
        candidate_count: 0,
        output_count: 0,
        reason: "no_candidates"
      }
    };
  }

  const activeMeta = {
    ...baseMeta,
    candidate_count: candidates.length,
    output_count: 0
  };
  const failOpen = env.MEMORY_FILTER_FAIL_OPEN === "true";

  try {
    const reranked = await rerankMemories(env, {
      query,
      memories: candidates,
      topK: input.priorityIds?.size ? Math.min(maxOutput, candidates.length) : maxOutput,
      maxContentChars: getMaxContentChars(env)
    });
    if (reranked.status === "error") {
      const errorMeta: MemoryFilterMeta = {
        ...activeMeta,
        status: "error",
        reason: reranked.reason ?? "reranker_error",
        reranker_status: reranked.status,
        reranker_model: reranked.model,
        reranker_count: reranked.data.length,
        ...(reranked.reason ? { reranker_reason: reranked.reason } : {})
      };
      if (failOpen) return buildFailOpenResult({ ...reranked, data: candidates }, maxOutput, errorMeta);
      return { data: [], meta: errorMeta };
    }
    const filtered = reranked.data.slice(0, maxOutput);
    if (filtered.length === 0) {
      const errorMeta: MemoryFilterMeta = {
        ...activeMeta,
        status: "empty",
        reason: reranked.reason ?? "empty_reranker_output",
        reranker_status: reranked.status,
        reranker_model: reranked.model,
        reranker_count: reranked.data.length,
        ...(reranked.reason ? { reranker_reason: reranked.reason } : {})
      };
      return { data: [], meta: errorMeta };
    }

    return {
      data: filtered,
      meta: {
        ...activeMeta,
        status: "success",
        output_count: filtered.length,
        reranker_status: reranked.status,
        reranker_model: reranked.model,
        reranker_count: reranked.data.length,
        ...(reranked.reason ? { reranker_reason: reranked.reason } : {})
      }
    };
  } catch (error) {
    console.error("memory filter failed", error);
    const errorMeta: MemoryFilterMeta = {
      ...activeMeta,
      status: "error",
      reason: error instanceof Error && error.message ? error.message : "reranker_error"
    };
    if (failOpen) {
      return {
        data: candidates.slice(0, maxOutput),
        meta: { ...errorMeta, output_count: Math.min(candidates.length, maxOutput), fallback_used: true }
      };
    }
    return { data: [], meta: errorMeta };
  }
}
