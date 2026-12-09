// The gateway's one call on the ChatGPT plan route: reshape, send, and shape the answer for the caller's protocol.
import type { Env } from "../types";
import type { Protocol } from "../gateway/config";
import type { Body } from "../gateway/protocol";
import { postResponses, type WaitUntil } from "./client";
import { anthropicErrorType, errorResponse, readFailure, type ApiFailure, type ErrorShape } from "./errors";
import { chatCompletionFromResponse, collectResponse, openChatStream } from "./fromResponses";
import { SseReader } from "./sse";
import { messageFromResponse, openMessagesStream } from "./toMessages";
import { ChatGptAuthError } from "./token";
import { REQUIRED_FIELDS, toChatGptRequest } from "./toResponses";
import { logUpstreamFailure, type RequestOrigin } from "../utils/upstreamLog";

export interface ChatGptTarget {
  /** The ChatGPT model name, without the chatgpt/ prefix. */
  model: string;
  /** What the caller called it, echoed back in chat.completion / the message and the recorder. */
  requestedModel: string;
  /** The gateway's normalization report; this call adds what it dropped. */
  removed: string[];
  /** Gateway-scoped opaque cache affinity, shared by the body key and session-id header. */
  sessionId?: string;
  recall?: string;
  /** Where the caller's request entered Cloudflare (`request.cf`), for the failure log. Absent for background jobs. */
  origin?: RequestOrigin;
}

/**
 * "unsupported capability" names the field that was refused. A top-level one is dropped and learned, so the next
 * request for the same model leaves it out from the start instead of paying a 400 first.
 * What is learned belongs to one model (another may accept it) and expires, since the plan route changes; and the
 * fields that carry the request's meaning (tools, tool_choice, text, instructions) are never dropped, because
 * answering without them is worse than the error.
 */
const LEARN_TTL_MS = 3600_000;
const NEVER_DROP = new Set([...REQUIRED_FIELDS, "tools", "tool_choice", "text", "instructions"]);
const learned = new Map<string, Map<string, number>>();
export function resetLearnedFields(): void { learned.clear(); }
function learnedFor(model: string, now = Date.now()): string[] {
  const fields = learned.get(model);
  if (!fields) return [];
  for (const [field, expires] of fields) if (expires <= now) fields.delete(field);
  return [...fields.keys()];
}

const MAX_LEARNING_ROUNDS = 3;
const noStore = { "cache-control": "no-store" };

/** What the caller's SDK parses: Anthropic clients read `{type:"error", error:{type, message}}`, the rest `{error:{...}}`. */
const shapeOf = (protocol: Protocol): ErrorShape => protocol === "messages" ? "anthropic" : "openai";
function authFailure(error: ChatGptAuthError, protocol: Protocol): Response {
  const body = protocol === "messages"
    ? { type: "error", error: { type: anthropicErrorType(error.status), message: error.message } }
    : { error: { message: error.message, type: "api_error", code: `chatgpt_${error.kind}`, param: null } };
  return Response.json(body, { status: error.status, headers: noStore });
}

/** What fetch throws when the call cannot be made or runs out of time; D1, decryption and parsing errors are not this. */
function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError" || error.name === "TimeoutError") return true;
  return error.name === "TypeError" && /fetch|network|connect|socket|dns|reset/i.test(error.message);
}

/** The failure log line for this route; the caller's response is built separately and is not changed by it. */
function logFailure(target: ChatGptTarget, failure: ApiFailure, stage: "response" | "stream", round: number, sends?: number,
    cfRay?: string | null): void {
  logUpstreamFailure({ provider: "chatgpt", model: target.model, stage, status: failure.status, code: failure.code,
    type: failure.type, param: failure.param, message: failure.message, request_id: failure.requestId, cf_ray: cfRay,
    round, sends, origin: target.origin });
}

export async function callChatGptUpstream(env: Env, protocol: Protocol, signal: AbortSignal | undefined,
    target: ChatGptTarget, payload: Body, waitUntil?: WaitUntil): Promise<Response> {
  const shape = shapeOf(protocol);
  const wantsStream = payload.stream === true;
  const includeUsage = payload.stream_options?.include_usage === true;
  const converted = toChatGptRequest(payload, protocol, target.model, target.recall);
  if (target.sessionId) converted.body.prompt_cache_key = target.sessionId;
  target.removed.push(...converted.removed);
  for (const field of learnedFor(target.model)) {
    if (converted.body[field] !== undefined) { delete converted.body[field]; target.removed.push(field); }
  }

  let upstream: Response | undefined;
  let round = 0;
  const trace = { sends: 0 };
  try {
    for (; round <= MAX_LEARNING_ROUNDS; round++) {
      trace.sends = 0;
      const response = await postResponses(env, converted.body, signal, waitUntil, target.sessionId, trace);
      if (response.ok) { upstream = response; break; }
      const failure = await readFailure(response);
      const param = failure.param;
      const droppable = failure.code === "subscription_sharing_unsupported_capability" && param && !param.includes(".")
        && !NEVER_DROP.has(param) && converted.body[param] !== undefined && round < MAX_LEARNING_ROUNDS;
      if (!droppable) {
        logFailure(target, failure, "response", round, trace.sends, response.headers.get("cf-ray"));
        return errorResponse(failure, {}, shape);
      }
      delete converted.body[param];
      const fields = learned.get(target.model) ?? new Map<string, number>();
      fields.set(param, Date.now() + LEARN_TTL_MS);
      learned.set(target.model, fields);
      target.removed.push(param);
      console.log("chatgpt route learned an unsupported field", { model: target.model, field: param });
    }
  } catch (error) {
    if (error instanceof ChatGptAuthError) {
      // The sign-in could not give a token (signed out, refresh refused or unreachable). The message is Aelios's own.
      logUpstreamFailure({ provider: "chatgpt", model: target.model, stage: "auth", status: error.status,
        code: `chatgpt_${error.kind}`, message: error.message, round, sends: trace.sends, origin: target.origin });
      return authFailure(error, protocol);
    }
    // The caller hanging up is not a failure worth a line. Anything else is logged (kind only, never the text) and
    // then handled by the caller as before.
    if (!signal?.aborted) {
      logUpstreamFailure({ provider: "chatgpt", model: target.model, stage: isNetworkError(error) ? "network" : "internal",
        code: error instanceof Error ? error.name : "unknown", message: error instanceof Error ? error.message : String(error),
        round, sends: trace.sends, origin: target.origin });
    }
    throw error;
  }
  if (!upstream?.body) {
    const failure: ApiFailure = { status: 502, code: "stream_ended", message: "ChatGPT sent no body.", param: null, requestId: null };
    logFailure(target, failure, "stream", round, trace.sends);
    return errorResponse(failure, {}, shape);
  }

  const requestId = upstream.headers.get("x-request-id");
  // The handler reads these two from AI Gateway responses; same names here keep it to one path.
  const labels: Record<string, string> = { ...noStore, "cf-aig-provider": "chatgpt", "cf-aig-model": target.requestedModel };
  if (requestId) labels["x-request-id"] = requestId;
  const sse = { ...labels, "content-type": "text/event-stream; charset=utf-8" };

  if (protocol === "responses" && wantsStream) return new Response(upstream.body, { status: 200, headers: sse });
  if (protocol === "chat" && wantsStream) {
    const opened = await openChatStream(upstream, { model: target.requestedModel, includeUsage });
    if ("failure" in opened) logFailure(target, opened.failure, "stream", round, trace.sends, upstream.headers.get("cf-ray"));
    return "failure" in opened ? errorResponse(opened.failure, labels, shape) : new Response(opened.stream, { status: 200, headers: sse });
  }
  if (protocol === "messages" && wantsStream) {
    const opened = await openMessagesStream(upstream, { model: target.requestedModel });
    if ("failure" in opened) logFailure(target, opened.failure, "stream", round, trace.sends, upstream.headers.get("cf-ray"));
    return "failure" in opened ? errorResponse(opened.failure, labels, shape) : new Response(opened.stream, { status: 200, headers: sse });
  }
  const reader = new SseReader(upstream.body);
  const collected = await collectResponse(reader, requestId);
  await reader.cancel();
  if (!collected.response) {
    const failure: ApiFailure = collected.failure ?? { status: 502, code: "stream_ended", message: "ChatGPT sent no result.", param: null, requestId };
    logFailure(target, failure, "stream", round, trace.sends, upstream.headers.get("cf-ray"));
    return errorResponse(failure, labels, shape);
  }
  const answer = protocol === "chat" ? chatCompletionFromResponse(collected.response, target.requestedModel)
    : protocol === "messages" ? messageFromResponse(collected.response, target.requestedModel) : collected.response;
  return Response.json(answer, { status: 200, headers: labels });
}
