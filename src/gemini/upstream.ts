import { object } from "../gateway/config";
import type { ResolvedUpstream } from "../gateway/upstream";
import type { Env } from "../types";
import { geminiResponseToOpenAIChat, geminiStreamToOpenAISse } from "./fromNative";
import { toGeminiNativeRequest } from "./toNative";
import type { GeminiRequestExtras, GeminiSafetyMode } from "./types";

export function isGeminiNativeEnabled(env: Env): boolean {
  return env.GEMINI_NATIVE_ENABLED?.trim().toLowerCase() === "true";
}

export function readGeminiSafetyMode(env: Env): GeminiSafetyMode {
  return env.GEMINI_SAFETY_SETTINGS?.trim().toLowerCase() === "off" ? "off" : "unset";
}

export function isGeminiWireEscapeEnabled(env: Env): boolean {
  return env.GEMINI_WIRE_ESCAPE?.trim().toLowerCase() === "true";
}

/**
 * Escape non-ASCII code units in serialized JSON as \uXXXX (RFC 8259).
 * JSON syntax is ASCII, so only string literals are affected. Parsing restores
 * the original text, including characters represented by surrogate pairs.
 */
export function escapeJsonNonAscii(json: string): string {
  let out = "";
  for (let i = 0; i < json.length; i++) {
    const code = json.charCodeAt(i);
    out += code > 0x7F ? `\\u${code.toString(16).padStart(4, "0")}` : json[i];
  }
  return out;
}

export function extractGeminiNativeModel(model: string): string {
  return model.trim().replace(/^google-ai-studio\//i, "").replace(/^models\//i, "");
}

export function geminiNativeEndpointUrl(resolved: ResolvedUpstream, model: string, stream: boolean): string {
  const base = resolved.accountId ? `${resolved.base}/google-ai-studio` : new URL(resolved.base).origin;
  const method = stream ? "streamGenerateContent?alt=sse" : "generateContent";
  return `${base}/v1beta/models/${encodeURIComponent(model)}:${method}`;
}

interface GeminiCallOptions {
  nativeModel: string;
  requestedModel: string;
  stream: boolean;
  extras?: GeminiRequestExtras;
  signal?: AbortSignal;
}

export async function callGeminiNativeUpstream(env: Env, url: string, headers: Headers, body: Record<string, unknown>,
  options: GeminiCallOptions): Promise<Response> {
  const payload = toGeminiNativeRequest(body, {
    nativeModel: options.nativeModel, safetyMode: readGeminiSafetyMode(env), extras: options.extras
  });
  const serialized = JSON.stringify(payload);
  const upstream = await fetch(url, {
    method: "POST", headers,
    body: isGeminiWireEscapeEnabled(env) ? escapeJsonNonAscii(serialized) : serialized,
    signal: options.signal, redirect: "manual"
  });
  // Clients match Google's original signature rejection text to decide whether to replay the history.
  if (!upstream.ok) return upstream;

  const labels = new Headers({
    "cf-aig-provider": upstream.headers.get("cf-aig-provider") || "google-ai-studio",
    "cf-aig-model": upstream.headers.get("cf-aig-model") || options.requestedModel,
    "cache-control": "no-store"
  });
  for (const name of ["x-request-id", "cf-aig-log-id"]) {
    const value = upstream.headers.get(name);
    if (value) labels.set(name, value);
  }
  const failure = (message: string) => Response.json({ error: { message, type: "api_error" } }, { status: 502, headers: labels });
  if (options.stream) {
    if (!upstream.body || !upstream.headers.get("content-type")?.includes("text/event-stream")) {
      await upstream.body?.cancel();
      return failure("Gemini did not return a streaming response.");
    }
    const streamOptions = object(body.stream_options) ? body.stream_options : undefined;
    labels.set("content-type", "text/event-stream; charset=utf-8");
    return new Response(geminiStreamToOpenAISse(upstream.body, {
      model: options.requestedModel, includeUsage: streamOptions?.include_usage !== false
    }), { headers: labels });
  }
  const data: unknown = await upstream.json().catch(() => undefined);
  if (!object(data)) return failure("Gemini returned an invalid JSON response.");
  if (object(data.error)) return Response.json({ error: data.error }, { status: 502, headers: labels });
  return Response.json(geminiResponseToOpenAIChat(data, options.requestedModel), { headers: labels });
}
