import type { Env, KeyProfile } from "../types";

export function resolveTargetModel(requestModel: string, profile: KeyProfile, env: Env): string {
  const publicModel = env.PUBLIC_MODEL_NAME || "companion";
  const defaultModel = env.CHAT_MODEL || env.DEFAULT_UPSTREAM_MODEL;
  const globalPassthrough = env.ALLOW_MODEL_PASSTHROUGH === "true";

  if (!defaultModel) {
    throw new Error("Missing CHAT_MODEL");
  }

  if (!requestModel || requestModel === publicModel) {
    return defaultModel;
  }

  if (profile.allowModelPassthrough || globalPassthrough) {
    return requestModel;
  }

  return defaultModel;
}

export type ProviderKind = "anthropic" | "google-native" | "openai-compatible";

export interface ClassifyProviderOptions {
  upstreamAddress?: string;
  provider?: string;
}

export function isGeminiModel(model: string): boolean {
  const name = model.trim();
  return /^gemini(?:$|-)/i.test(name.slice(name.lastIndexOf("/") + 1));
}

export function isGoogleAiStudioUpstream(address?: string): boolean {
  if (!address?.trim()) return false;
  try {
    const url = new URL(address.trim());
    return url.protocol === "https:" && url.hostname === "generativelanguage.googleapis.com" &&
      !url.username && !url.password && !url.port;
  } catch {
    return false;
  }
}

export function classifyProvider(model: string, options?: ClassifyProviderOptions): ProviderKind {
  const value = model.toLowerCase();
  if (value.includes("anthropic") || value.includes("claude")) return "anthropic";
  if (isGeminiModel(model) && (options?.provider?.trim().toLowerCase() === "google-ai-studio" ||
    value.trim().startsWith("google-ai-studio/") || isGoogleAiStudioUpstream(options?.upstreamAddress))) {
    return "google-native";
  }
  return "openai-compatible";
}
