import { SseReader } from "../chatgpt/sse";
import type { OpenAIChatResponse, TokenUsage } from "../types";
import type {
  GeminiCandidate, GeminiFunctionCall, GeminiGenerateContentResponse, GeminiPart, GeminiPromptFeedback, GeminiUsageMetadata
} from "./types";

type FinishReason = "stop" | "tool_calls" | "length" | "content_filter";
const DONE = "data: [DONE]\n\n";
const frame = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;

function blockReason(feedback?: GeminiPromptFeedback): string | undefined {
  return feedback?.blockReason === "BLOCK_REASON_UNSPECIFIED" ? undefined : feedback?.blockReason;
}

export function mapGeminiFinishReason(reason: string | undefined, hasToolCalls: boolean, blocked?: string): FinishReason | null {
  if (blocked) return "content_filter";
  if (!reason || reason === "FINISH_REASON_UNSPECIFIED") return null;
  if (reason === "STOP") return hasToolCalls ? "tool_calls" : "stop";
  if (reason === "MAX_TOKENS" || reason === "CONTINUATION") return "length";
  // OpenAI chat has no terminal reason for Google's other rejected or failed generations.
  return "content_filter";
}

function providerMetadata(candidate?: GeminiCandidate, feedback?: GeminiPromptFeedback) {
  const reason = blockReason(feedback);
  const ratings = candidate?.safetyRatings ?? feedback?.safetyRatings;
  return { google: {
    ...(candidate?.finishReason ? { finish_reason: candidate.finishReason } : {}),
    ...(candidate?.finishMessage ? { finish_message: candidate.finishMessage } : {}),
    ...(reason ? { block_reason: reason } : {}),
    ...(feedback?.blockReasonMessage ? { block_reason_message: feedback.blockReasonMessage } : {}),
    ...(ratings ? { safety_ratings: ratings } : {}),
    ...(!candidate && !reason ? { finish_reason: "EMPTY_CANDIDATES" } : {})
  } };
}

export function mapGeminiUsage(usage: GeminiUsageMetadata): TokenUsage {
  const prompt = usage.promptTokenCount ?? 0;
  const completion = usage.candidatesTokenCount ?? 0;
  const reasoning = usage.thoughtsTokenCount ?? 0;
  const cached = usage.cachedContentTokenCount ?? 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: usage.totalTokenCount ?? prompt + completion + reasoning + (usage.toolUsePromptTokenCount ?? 0),
    ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(reasoning > 0 ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {})
  };
}

function completionId(responseId?: string): string {
  return `chatcmpl-${responseId || crypto.randomUUID()}`;
}

function isFunctionCall(part: GeminiPart): part is GeminiPart & { functionCall: GeminiFunctionCall } {
  return typeof part.functionCall?.name === "string" && part.functionCall.name.length > 0;
}

function chatToolCall(part: GeminiPart & { functionCall: GeminiFunctionCall }, id: string, choice: number, index: number) {
  const call = part.functionCall;
  return {
    id: call.id || `call_${id.slice("chatcmpl-".length)}_${choice}_${index}`,
    type: "function" as const,
    function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
    ...(typeof part.thoughtSignature === "string" && part.thoughtSignature.length ? {
      extra_content: { google: { thought_signature: part.thoughtSignature } }
    } : {})
  };
}

export function geminiResponseToOpenAIChat(native: GeminiGenerateContentResponse, model: string): OpenAIChatResponse {
  const id = completionId(native.responseId);
  const candidates = native.candidates ?? [];
  const blocked = blockReason(native.promptFeedback);
  const empty = !candidates.length || Boolean(blocked);
  const choices = empty ? [{
    index: 0,
    message: { role: "assistant" as const, content: null },
    finish_reason: "content_filter" as const,
    provider_metadata: providerMetadata(undefined, native.promptFeedback)
  }] : candidates.map((candidate, position) => {
    const index = candidate.index ?? position;
    const parts = (candidate.content?.parts ?? []).filter(part => part.thought !== true);
    const toolCalls = parts.filter(isFunctionCall).map((part, toolIndex) => chatToolCall(part, id, index, toolIndex));
    const text = parts.map(part => typeof part.text === "string" ? part.text : "").join("");
    const finish = mapGeminiFinishReason(candidate.finishReason, toolCalls.length > 0);
    return {
      index,
      message: { role: "assistant" as const, content: text || (toolCalls.length || finish === "content_filter" ? null : ""),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
      finish_reason: finish,
      ...(finish === "content_filter" ? { provider_metadata: providerMetadata(candidate, native.promptFeedback) } : {})
    };
  });
  const metadata = choices.find(choice => choice.provider_metadata)?.provider_metadata;
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices,
    ...(metadata ? { provider_metadata: metadata } : {}),
    ...(native.usageMetadata ? { usage: mapGeminiUsage(native.usageMetadata) } : {})
  };
}

interface StreamOptions { model: string; includeUsage?: boolean }
interface ChoiceState { sentRole: boolean; nextTool: number; finished: boolean }

/** One Gemini event at a time, with independent tool indexes and finish state for each candidate. */
export class GeminiStreamTranslator {
  private id?: string;
  private readonly created = Math.floor(Date.now() / 1000);
  private readonly choices = new Map<number, ChoiceState>();
  private usage?: GeminiUsageMetadata;
  private sawEvent = false;
  private ended = false;
  private blocked = false;

  constructor(private readonly options: StreamOptions) {}

  private get responseId(): string {
    this.id ??= completionId();
    return this.id;
  }

  private chunk(choices: unknown[], extra = {}): string {
    return frame({ id: this.responseId, object: "chat.completion.chunk", created: this.created,
      model: this.options.model, choices, ...extra });
  }

  private state(index: number): ChoiceState {
    let state = this.choices.get(index);
    if (!state) {
      state = { sentRole: false, nextTool: 0, finished: false };
      this.choices.set(index, state);
    }
    return state;
  }

  private choice(index: number, state: ChoiceState, delta: Record<string, unknown>, finish: FinishReason | null = null,
    metadata?: ReturnType<typeof providerMetadata>): string {
    const role = state.sentRole ? {} : { role: "assistant" };
    state.sentRole = true;
    return this.chunk([{ index, delta: { ...role, ...delta }, finish_reason: finish }],
      metadata ? { provider_metadata: metadata } : {});
  }

  private candidate(candidate: GeminiCandidate, index: number, out: string[]): void {
    const state = this.state(index);
    if (state.finished) return;
    for (const part of candidate.content?.parts ?? []) {
      if (part.thought === true) continue;
      if (typeof part.text === "string" && part.text.length) {
        out.push(this.choice(index, state, { content: part.text }));
      }
      if (isFunctionCall(part)) {
        const toolIndex = state.nextTool++;
        const call = chatToolCall(part, this.responseId, index, toolIndex);
        out.push(this.choice(index, state, { tool_calls: [{ index: toolIndex, ...call }] }));
      }
    }
    const finish = mapGeminiFinishReason(candidate.finishReason, state.nextTool > 0);
    if (!finish) return;
    state.finished = true;
    const metadata = finish === "content_filter" ? providerMetadata(candidate) : undefined;
    out.push(this.choice(index, state, {}, finish, metadata));
  }

  push(native: GeminiGenerateContentResponse): string[] {
    if (this.ended) return [];
    if (native.responseId) this.id ??= completionId(native.responseId);
    if (native.usageMetadata) this.usage = { ...this.usage, ...native.usageMetadata };
    if (native.error) {
      this.ended = true;
      return [frame({ error: native.error }), DONE];
    }
    this.sawEvent = true;
    if (this.blocked) return [];
    if (blockReason(native.promptFeedback)) {
      this.blocked = true;
      return [this.choice(0, this.state(0), {}, "content_filter", providerMetadata(undefined, native.promptFeedback))];
    }
    const out: string[] = [];
    for (const [position, candidate] of (native.candidates ?? []).entries()) {
      this.candidate(candidate, candidate.index ?? position, out);
    }
    return out;
  }

  end(): string[] {
    if (this.ended) return [];
    this.ended = true;
    const out: string[] = [];
    if (this.sawEvent && !this.choices.size) {
      out.push(this.choice(0, this.state(0), {}, "content_filter", providerMetadata()));
    }
    if (this.usage && this.options.includeUsage !== false) out.push(this.chunk([], { usage: mapGeminiUsage(this.usage) }));
    out.push(DONE);
    return out;
  }
}

export function geminiStreamToOpenAISse(body: ReadableStream<Uint8Array>, options: StreamOptions): ReadableStream<Uint8Array> {
  const reader = new SseReader(body);
  const translator = new GeminiStreamTranslator(options);
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          const event = await reader.next();
          const lines = event ? translator.push(event) : translator.end();
          if (lines.length) controller.enqueue(encoder.encode(lines.join("")));
          if (!event || lines.at(-1) === DONE) {
            controller.close();
            await reader.cancel();
          }
          if (lines.length || !event) return;
        }
      } catch (error) {
        controller.error(error);
        await reader.cancel(error);
      }
    },
    cancel(reason) { return reader.cancel(reason); }
  });
}
