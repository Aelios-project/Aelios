import { archiveWriteStatements, chatArchiveEnabled, type ArchiveMessage } from "../db/chatArchive";
import type { Env } from "../types";
import { insertMessageFts } from "../memory/fts";
import { captureRememberNow } from "../memory/rememberNow";
import { sha256Hex } from "../utils/hash";
import { getSseData, splitSseEvents } from "../utils/sseParser";
import { cleanMessageText } from "../utils/sanitize";
import { CodeFilter, isSpeechTool, replaceCodeIn, stripCodeContent } from "./coding";
import { identityNamespace, object, type Identity, type Protocol } from "./config";
import { canonical, inputItems, visibleText, type Body, type Turn } from "./protocol";

// Two JSON-escaped text fields plus metadata fit within a Queue message.
const TEXT_LIMIT = 8000;
/** A streamed tool call's arguments are held up to this much (8,000 characters even when \u-escaped). */
const TOOL_ARGS_LIMIT = 64000;
const RESPONSE_TOOL_TYPES = new Set(["function_call", "custom_tool_call"]);

export interface GatewayExchange {
  type: "gateway_exchange";
  id: string;
  userId: string;
  injectionTurnId?: string;
  namespace: string;
  profile: string;
  conversationId: string;
  protocol: Protocol;
  kind: Turn["kind"];
  userText: string;
  assistantText: string;
  captureKind?: "visible" | "includes_tool";
  model: string;
  requestedModel?: string;
  provider: string;
  httpStatus: number;
  completion: "complete" | "incomplete" | "failed" | "truncated";
  createdAt: string;
  stream: boolean;
}
/** `session` stands in for the x-aelios-session-id header when the caller has it some other way (the hook endpoints). */
export async function prepareExchange(request: Request, body: Body, identity: Identity,
  protocol: Protocol, turn: Turn, source: string, session: string | null = null): Promise<GatewayExchange> {
  const scopeSession = session || request.headers.get("x-aelios-session-id") || request.headers.get("session_id") ||
    request.headers.get("x-session-id") || body.metadata?.session_id || "unscoped";
  const namespace = identityNamespace(identity);
  const scope = canonical([namespace, identity.slug, source, scopeSession]);
  const conversationId = `gw_${await sha256Hex(scope)}`;
  const prefix = inputItems(body, protocol).slice(0, turn.index + 1);
  const userId = `gw_user_${await sha256Hex(canonical([scope, protocol, prefix]))}`;
  const id = `gw_req_${await sha256Hex(canonical([scope, protocol, turn.kind, body,
    request.headers.get("x-aelios-request-id") || ""]))}`;
  const turnHint = request.headers.get("x-aelios-request-id")?.trim();
  const injectionTurnId = turnHint ? `gw_turn_${await sha256Hex(canonical([scope, protocol, turnHint]))}` : userId;
  return { type: "gateway_exchange", id, userId, injectionTurnId, namespace, profile: identity.slug,
    conversationId, protocol, kind: turn.kind, userText: turn.text.slice(0, TEXT_LIMIT), assistantText: "",
    model: "", requestedModel: body.model, provider: "", httpStatus: 0, completion: turn.text.length > TEXT_LIMIT ? "truncated" : "incomplete",
    createdAt: new Date().toISOString(), stream: body.stream === true };
}

export async function persistExchange(env: Env, e: GatewayExchange): Promise<void> {
  const spoken = cleanMessageText(e.assistantText);
  const statements = [env.DB.prepare(`INSERT INTO gateway_exchanges
    (id, namespace, profile, conversation_id, protocol, kind, user_text, assistant_text,
     upstream_model, upstream_provider, http_status, completion_status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET assistant_text = excluded.assistant_text,
      upstream_model = excluded.upstream_model, upstream_provider = excluded.upstream_provider,
      http_status = excluded.http_status, completion_status = excluded.completion_status
    WHERE gateway_exchanges.completion_status != 'complete'`)
    .bind(e.id, e.namespace, e.profile, e.conversationId, e.protocol, e.kind, e.userText, spoken,
      e.model, e.provider, e.httpStatus, e.completion, e.createdAt)];
  // Auxiliary tasks and incomplete outputs never become relationship memories.
  const added: Array<{ index: number; id: string; content: string }> = [];
  const archive: ArchiveMessage[] = [];
  const shouldArchive = chatArchiveEnabled(env);
  if (e.kind !== "auxiliary") {
    statements.push(env.DB.prepare("INSERT OR IGNORE INTO conversations (id, namespace, created_at, updated_at) VALUES (?, ?, ?, ?)")
      .bind(e.conversationId, e.namespace, e.createdAt, e.createdAt));
    const addMessage = (id: string, role: ArchiveMessage["role"], content: string, seq: number) => {
      added.push({ index: statements.length, id, content });
      if (shouldArchive) archive.push({ id, role, content, conversation_id: e.conversationId,
        source: `gateway:${e.profile}`, created_at: e.createdAt, position: Date.parse(e.createdAt) });
      statements.push(env.DB.prepare(`INSERT OR IGNORE INTO messages
      (id, conversation_id, namespace, role, content, source, client_message_hash, upstream_model,
       upstream_provider, request_model, stream, finish_reason, created_at, seq, capture_kind)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, e.conversationId, e.namespace, role, content, `gateway:${e.profile}`, id,
      e.model, e.provider, e.requestedModel ?? e.profile, e.stream ? 1 : 0, e.completion, e.createdAt, seq, role === "assistant" ? e.captureKind ?? null : "visible"));
    };
    if (e.kind === "human" && e.userText && e.completion !== "truncated") addMessage(e.userId, "user", e.userText, 0);
    if (e.completion === "complete" && spoken) addMessage(`${e.id}:assistant`, "assistant", spoken, 1);
  }
  if (archive.length) statements.push(...await archiveWriteStatements(env.DB, e.namespace, archive));
  const results = await env.DB.batch(statements);
  // Index only rows this batch actually inserted. An ignored insert means the row (and its
  // FTS entry) already exists: the user line was usually captured on the request path by
  // persistHumanUtterance, and queue retries repeat the whole exchange.
  for (const message of added) {
    if ((results[message.index]?.meta?.changes ?? 0) === 0) continue;
    await insertMessageFts(env.DB, { namespace: e.namespace, messageId: message.id, content: message.content });
  }
  if (e.kind === "human" && e.userText && e.completion !== "truncated") {
    try {
      const remembered = await captureRememberNow(env, {
        namespace: e.namespace,
        userText: e.userText,
        messageId: e.userId
      });
      if (remembered.wrote) {
        console.log("remember-now wrote memory", {
          namespace: e.namespace,
          id: remembered.id,
          indexed: remembered.indexed === true
        });
      }
    } catch (error) {
      console.error("remember-now failed", { namespace: e.namespace, error });
    }
  }
}

/**
 * A finished step with nothing to keep adds no rows. If an earlier try of the same request failed or
 * was cut off, its row is marked done, as a full write would (a primary-key lookup, no write otherwise).
 */
export async function settleExchange(env: Env, e: GatewayExchange): Promise<void> {
  await env.DB.prepare(`UPDATE gateway_exchanges SET assistant_text = '', upstream_model = ?, upstream_provider = ?,
      http_status = ?, completion_status = 'complete'
    WHERE id = ? AND completion_status != 'complete'`)
    .bind(e.model, e.provider, e.httpStatus, e.id).run();
}

export async function persistHumanUtterance(
  env: Env,
  e: GatewayExchange
): Promise<{ saved: boolean; indexed: boolean; remember: { wrote: boolean; indexed?: boolean; id?: string } }> {
  if (e.kind !== "human" || !e.userText || e.completion === "truncated") {
    return { saved: false, indexed: false, remember: { wrote: false } };
  }
  const [, inserted] = await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO conversations (id, namespace, created_at, updated_at) VALUES (?, ?, ?, ?)")
      .bind(e.conversationId, e.namespace, e.createdAt, e.createdAt),
    env.DB.prepare(`INSERT OR IGNORE INTO messages
      (id, conversation_id, namespace, role, content, source, client_message_hash, upstream_model,
       upstream_provider, request_model, stream, finish_reason, created_at, seq)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(e.userId, e.conversationId, e.namespace, "user", e.userText, `gateway:${e.profile}`, e.userId,
        e.model, e.provider, e.requestedModel ?? e.profile, e.stream ? 1 : 0, e.completion, e.createdAt, 0)
  ]);
  // A client retry of the same turn hits the existing row, which is already indexed.
  const indexed = (inserted?.meta?.changes ?? 0) > 0 && await insertMessageFts(env.DB, {
    namespace: e.namespace,
    messageId: e.userId,
    content: e.userText
  });
  let remember: { wrote: boolean; indexed?: boolean; id?: string } = { wrote: false };
  try {
    remember = await captureRememberNow(env, {
      namespace: e.namespace,
      userText: e.userText,
      messageId: e.userId
    });
  } catch (error) {
    console.error("remember-now failed", { namespace: e.namespace, error });
  }
  return { saved: true, indexed, remember };
}
export async function dispatchExchange(env: Env, exchange: GatewayExchange): Promise<void> {
  if (env.MEMORY_QUEUE) {
    try { await env.MEMORY_QUEUE.send(exchange); return; }
    catch { console.error("gateway queue send failed; writing exchange directly", { id: exchange.id }); }
  }
  await persistExchange(env, exchange);
}

/** Model-generated tool call as stored speech. Tool *results* never go through here. */
export function formatToolCall(name: string, input: unknown): string {
  const label = String(name || "tool").trim() || "tool";
  const value = coerceToolInput(input);
  if (value == null || value === "") return label;
  if (typeof value === "string") return `${label} ${value}`;
  try { return `${label} ${JSON.stringify(value)}`; }
  catch { return label; }
}

function coerceToolInput(input: unknown): unknown {
  if (typeof input !== "string") return input;
  const trimmed = input.trim();
  if (!trimmed) return "";
  try { return JSON.parse(trimmed); }
  catch { return trimmed; }
}

type ToolBuffer = { name: string; json: string; clipped: boolean };

function addArguments(buf: ToolBuffer, piece: string): void {
  if (!piece || buf.clipped) return;
  if (buf.json.length + piece.length > TOOL_ARGS_LIMIT) buf.clipped = true;
  buf.json = (buf.json + piece).slice(0, TOOL_ARGS_LIMIT);
}

// Streamed events whose JSON can change nothing the collector records, told apart without parsing them. A thinking
// model sends most of its reply as such events (one per few tokens), and JSON.parse on each was most of the cost of
// reading a stream. A real key/value pair can be matched on the raw text: inside a JSON string every quote is
// escaped, so `"type": "thinking_delta"` with unescaped quotes is structure, never quoted text. Any event naming
// an error is parsed. The only field such an event can still set is the top-level `model`; see skippedModel.
const CHAT_RECORDED = /"content"\s*:(?!\s*null)|"tool_calls"\s*:|"finish_reason"\s*:(?!\s*null)/;
const MESSAGES_UNRECORDED = /"type"\s*:\s*"(?:thinking_delta|signature_delta|ping)"/;
const RESPONSES_UNRECORDED = /"type"\s*:\s*"response\.reasoning(?:_summary)?(?:_text)?\.delta"/;
const MAY_ERROR = /"error"/;
const HAS_MODEL = /"model"\s*:/;

/** True when parsing `raw` could change nothing but the collector's model (see the note above). */
export function carriesNothingRecorded(protocol: Protocol, raw: string): boolean {
  if (MAY_ERROR.test(raw)) return false;
  if (protocol === "chat") return !CHAT_RECORDED.test(raw);
  if (protocol === "messages") return MESSAGES_UNRECORDED.test(raw);
  return RESPONSES_UNRECORDED.test(raw);
}

export class OutputCollector {
  text = "";
  complete = false;
  failed = false;
  truncated = false;
  /** The output outgrew what the gateway buffers, so part of it was never seen. */
  overflow = false;
  hasRecordedTool = false;
  /** Filtered work calls and the speech kept when a reply contains them. */
  workCalls = 0;
  spoken = "";
  spokenTruncated = false;
  model = "";
  private rest = "";
  private decoder = new TextDecoder();
  private pending = new Map<number, ToolBuffer>();
  private chatTools = new Map<number, ToolBuffer>();
  private sealed = false;
  /** The latest skipped event that names a `model`, with no parsed `model` after it: parsed once in finish(). */
  private skippedModel: string | null = null;
  /** Code blocks become [code] as the text streams in, before the cap. */
  private filter: CodeFilter | null;
  /** `parseAll` turns off the skip above; only the tests use it, to compare against parsing every event. */
  constructor(readonly protocol: Protocol, readonly filterCode = false, private readonly parseAll = false) {
    this.filter = filterCode ? new CodeFilter(text => this.keep(text)) : null;
  }
  private append(text: unknown): void {
    if (typeof text !== "string") return;
    if (this.filter) this.filter.push(text);
    else this.keep(text);
  }
  private keep(text: string): void {
    if (this.text.length + text.length > TEXT_LIMIT) this.truncated = true;
    this.text = (this.text + text).slice(0, TEXT_LIMIT);
  }
  private appendSpoken(text: string): void {
    if (!text) return;
    const spoken = this.spoken ? `${this.spoken}\n${text}` : text;
    if (spoken.length > TEXT_LIMIT) this.spokenTruncated = true;
    this.spoken = spoken.slice(0, TEXT_LIMIT);
  }
  private appendTool(name: string, input: unknown, clipped = false): void {
    if (this.filterCode && !isSpeechTool(String(name || ""))) { this.workCalls += 1; return; }
    const line = formatToolCall(name, this.filterCode ? replaceCodeIn(coerceToolInput(input)) : input);
    if (!line) return;
    this.hasRecordedTool = true;
    if (clipped) { this.truncated = true; if (this.filterCode) this.spokenTruncated = true; }
    if (this.filterCode) this.appendSpoken(line);
    this.filter?.end();
    if (this.text && !this.text.endsWith("\n")) this.keep("\n");
    this.keep(`${line}\n`);
  }
  private notePending(index: number, name: string, json = ""): void {
    const existing = this.pending.get(index) || { name: "", json: "", clipped: false };
    if (name) existing.name = name;
    addArguments(existing, json);
    this.pending.set(index, existing);
  }
  private flushPending(): void {
    for (const [, tool] of [...this.pending.entries()].sort((a, b) => a[0] - b[0])) {
      this.appendTool(tool.name, tool.json, tool.clipped);
    }
    this.pending.clear();
    for (const [, tool] of [...this.chatTools.entries()].sort((a, b) => a[0] - b[0])) {
      this.appendTool(tool.name, tool.json, tool.clipped);
    }
    this.chatTools.clear();
  }
  json(data: unknown): void {
    if (!object(data)) return;
    if (typeof data.model === "string") this.model = data.model;
    if (this.protocol === "chat") {
      const first = data.choices?.find((c: Body) => c.index === 0) || data.choices?.[0];
      this.append(visibleText(first?.message?.content));
      for (const call of first?.message?.tool_calls || []) {
        this.appendTool(call.function?.name || call.name, call.function?.arguments ?? call.arguments);
      }
      this.complete = !!first?.finish_reason && !["length", "content_filter"].includes(first.finish_reason);
    } else if (this.protocol === "messages") {
      for (const block of Array.isArray(data.content) ? data.content : []) {
        if (!object(block)) continue;
        if (block.type === "text" && typeof block.text === "string") this.append(block.text);
        if (block.type === "tool_use") this.appendTool(block.name, block.input);
      }
      this.complete = !!data.stop_reason && !["max_tokens", "refusal"].includes(data.stop_reason);
    } else {
      const items: unknown[] = Array.isArray(data.output) ? data.output : [];
      const lastWork = this.filterCode ? items.reduce<number>((last, item, index) =>
        object(item) && RESPONSE_TOOL_TYPES.has(item.type) && !isSpeechTool(String(item.name || "")) ? index : last, -1) : -1;
      for (const [index, item] of items.entries()) {
        if (!object(item)) continue;
        if (item.type === "message" && item.role === "assistant") {
          const text = visibleText(item.content);
          this.append(text);
          if (lastWork >= 0 && (item.phase === "final_answer" || (item.phase == null && index > lastWork))) {
            this.appendSpoken(stripCodeContent(cleanMessageText(text)));
          }
        }
        if (RESPONSE_TOOL_TYPES.has(item.type)) {
          this.appendTool(item.name, item.arguments ?? item.input);
        }
      }
      this.complete = data.status === "completed";
    }
    this.failed = !!data.error || data.status === "failed";
  }
  chunk(bytes: Uint8Array): void {
    const parsed = splitSseEvents(this.rest + this.decoder.decode(bytes, { stream: true }));
    this.rest = parsed.rest;
    for (const event of parsed.events) this.event(event);
    if (this.rest.length > 128000) { this.rest = ""; this.truncated = true; this.overflow = true; }
  }
  private event(event: string): void {
    const raw = getSseData(event);
    if (!raw || raw === "[DONE]") return;
    if (!this.parseAll && carriesNothingRecorded(this.protocol, raw)) {
      if (HAS_MODEL.test(raw)) this.skippedModel = raw;
      return;
    }
    let data: Body;
    try { data = JSON.parse(raw); } catch { return; }
    if (!object(data)) return;
    if (typeof data.model === "string") { this.model = data.model; this.skippedModel = null; }
    if (data.type === "error" || data.error) { this.failed = true; this.complete = false; }
    if (this.protocol === "chat") {
      const c = data.choices?.find((choice: Body) => choice.index === 0);
      this.append(c?.delta?.content);
      for (const call of c?.delta?.tool_calls || []) {
        const index = typeof call.index === "number" ? call.index : 0;
        const buf = this.chatTools.get(index) || { name: "", json: "", clipped: false };
        if (call.function?.name) buf.name += call.function.name;
        if (typeof call.function?.arguments === "string") addArguments(buf, call.function.arguments);
        if (typeof call.name === "string" && !call.function?.name) buf.name += call.name;
        this.chatTools.set(index, buf);
      }
      if (c?.finish_reason) this.complete = !["length", "content_filter"].includes(c.finish_reason);
    } else if (this.protocol === "messages") {
      if (data.type === "message_start" && data.message?.model) this.model = data.message.model;
      if (data.type === "content_block_start" && data.content_block?.type === "text") this.append(data.content_block.text);
      if (data.type === "content_block_delta" && data.delta?.type === "text_delta") this.append(data.delta.text);
      if (data.type === "content_block_start" && data.content_block?.type === "tool_use") {
        this.notePending(data.index, data.content_block.name || "tool");
      }
      if (data.type === "content_block_delta" && data.delta?.type === "input_json_delta") {
        this.notePending(data.index, "", data.delta.partial_json || "");
      }
      if (data.type === "content_block_stop" && this.pending.has(data.index)) {
        const tool = this.pending.get(data.index)!;
        this.pending.delete(data.index);
        this.appendTool(tool.name, tool.json, tool.clipped);
      }
      if (data.type === "message_delta" && ["max_tokens", "refusal"].includes(data.delta?.stop_reason)) this.failed = true;
      if (data.type === "message_stop") this.complete = !this.failed;
    } else {
      if (data.type === "response.output_text.delta") this.append(data.delta);
      if (data.type === "response.function_call_arguments.delta" && typeof data.delta === "string") {
        this.notePending(typeof data.output_index === "number" ? data.output_index : 0, "", data.delta);
      }
      if (data.type === "response.output_item.added" && object(data.item) && RESPONSE_TOOL_TYPES.has(data.item.type)) {
        this.notePending(typeof data.output_index === "number" ? data.output_index : 0, data.item.name || "tool",
          typeof data.item.arguments === "string" ? data.item.arguments : "");
      }
      if (["response.completed", "response.incomplete", "response.failed"].includes(data.type)) {
        this.filter?.end();
        const streamed = this.text;
        this.pending.clear();
        this.text = "";
        this.workCalls = 0;
        this.spoken = "";
        this.spokenTruncated = false;
        this.json(data.response);
        this.filter?.end();
        if (!this.text) this.text = streamed;
      }
    }
  }
  finish(): void {
    this.rest += this.decoder.decode();
    if (this.rest.trim()) this.event(this.rest);
    this.rest = "";
    if (this.skippedModel !== null) {
      // The model the old one-parse-per-event reading ended on: the last event with a string `model`.
      try {
        const data = JSON.parse(this.skippedModel);
        if (object(data) && typeof data.model === "string") this.model = data.model;
      } catch { /* not JSON: the old reading skipped it too */ }
      this.skippedModel = null;
    }
    this.flushPending();
    this.filter?.end();
    if (this.sealed) return;
    this.sealed = true;
    this.spoken = cleanMessageText(this.spoken);
    const text = cleanMessageText(this.text);
    this.text = this.filterCode ? stripCodeContent(text) || this.spoken : text;
  }
}

// How much of the recorded copy one read hands to JavaScript at least. A reply is a few hundred bytes per second of
// small SSE events; reading the copy in blocks this size wakes the Worker a few times per reply instead of once
// per event, and each block is fed to the collector right away, so memory stays bounded as before.
const RECORD_BLOCK_BYTES = 64 * 1024;

type ByobReader = ReadableStreamBYOBReader & {
  readAtLeast?: (min: number, view: Uint8Array) => Promise<ReadableStreamReadResult<Uint8Array>>;
};
type NativePassThrough = new () => TransformStream<Uint8Array, Uint8Array>;

/** Reads a native byte stream to its end in blocks of at least RECORD_BLOCK_BYTES (fewer only at the end). */
async function readBlocks(stream: ReadableStream<Uint8Array>, take: (bytes: Uint8Array) => void): Promise<void> {
  const reader = stream.getReader({ mode: "byob" }) as ByobReader;
  for (;;) {
    const { done, value } = reader.readAtLeast
      ? await reader.readAtLeast(RECORD_BLOCK_BYTES, new Uint8Array(RECORD_BLOCK_BYTES))
      : await reader.read(new Uint8Array(RECORD_BLOCK_BYTES));
    if (value?.byteLength) take(value);
    if (done) return;
  }
}

/** The two branches of the teed reply: one becomes the response body, the other is read for the record. */
interface Split {
  body: ReadableStream<Uint8Array>;
  /** Resolves once the recording branch has ended (normally, by the client leaving, or by an upstream error). */
  recorded: Promise<void>;
}

/**
 * On Workers. The client's branch is piped into a native IdentityTransformStream that is the response body: its
 * chunks never enter JavaScript, and the pipe's promise rejecting is how the Worker hears the client left (nothing
 * else reports that for a native body). The recording branch is piped into a second one and read in blocks.
 * Client gone: the recording pipe is aborted, which cancels that branch; with both branches cancelled the tee
 * cancels the upstream body. preventAbort leaves the recording side open on that abort or on an upstream error,
 * and closing it by hand lets the reader finish with the bytes it already has.
 */
function splitNative(body: ReadableStream<Uint8Array>, Native: NativePassThrough, take: (bytes: Uint8Array) => void,
  interrupt: () => void, ctx: ExecutionContext): Split {
  const [forClient, forRecord] = body.tee();
  const toClient = new Native();
  const toRecord = new Native();
  const stopRecording = new AbortController();
  const recordPipe = forRecord.pipeTo(toRecord.writable, { signal: stopRecording.signal, preventAbort: true });
  let closing: Promise<void> | null = null;
  const closeRecording = () => closing ??= (async () => {
    await recordPipe.catch(() => {});
    try { await toRecord.writable.close(); } catch { /* already closed or errored */ }
  })();
  recordPipe.catch(() => { interrupt(); void closeRecording(); });
  ctx.waitUntil(forClient.pipeTo(toClient.writable).catch(() => {
    interrupt();
    stopRecording.abort();
    return closeRecording();
  }));
  return { body: toClient.readable, recorded: readBlocks(toRecord.readable, take) };
}

/**
 * Without IdentityTransformStream (Node, where the tests run): the client's branch goes through a plain
 * ReadableStream whose cancel reports the client leaving, and the recording branch is read chunk by chunk.
 * Node's pipeTo does not reject when the destination's reader cancels while the other tee branch is being piped,
 * so the Workers path cannot be used there; tests/record-stream-workerd.test.ts runs that path in workerd.
 */
function splitPortable(body: ReadableStream<Uint8Array>, take: (bytes: Uint8Array) => void, interrupt: () => void): Split {
  const [forClient, forRecord] = body.tee();
  const clientReader = forClient.getReader();
  const recordReader = forRecord.getReader();
  const gone = () => { interrupt(); recordReader.cancel().catch(() => {}); };
  const client = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const item = await clientReader.read();
        if (item.done) controller.close(); else controller.enqueue(item.value);
      } catch (error) { gone(); controller.error(error); }
    },
    async cancel(reason) { gone(); await clientReader.cancel(reason); }
  });
  const recorded = (async () => {
    for (;;) {
      const { done, value } = await recordReader.read();
      if (done) return;
      if (value?.byteLength) take(value);
    }
  })();
  return { body: client, recorded };
}

/**
 * Hands the reply to the client as it arrives and records it from a copy.
 *
 * Why: the old wrapper was a ReadableStream of our own around the body, so every network chunk woke the Worker for
 * a pull, a decode, an SSE split and a JSON.parse. A thinking model streams one event per few tokens, and that
 * per-event work, not the request itself, was what made long replies expensive: about 8 ms of CPU per second of
 * streaming in a free-plan deployment's own numbers, about 0.2 ms per event measured in local workerd, against a
 * 10 ms limit. Now the body is teed (splitNative): the client's branch goes out through a native pass-through
 * without entering JavaScript, and the recording branch is read in blocks of 64 KiB, each fed straight to the
 * same OutputCollector, so the record (text, tools, model, complete / failed / truncated / overflow, the code
 * filter) and its memory bounds are those of the per-chunk reading.
 *
 * `onFinish` runs once, after the recording branch ends, with `interrupted` true when the client left or upstream
 * failed before the end. A client that leaves cancels the upstream body; the part already received is recorded.
 * Not kept from the old wrapper: upstream is no longer read at the client's pace (the tee buffers what a slow
 * client has not taken yet, natively), and a client that leaves after the upstream body has ended no longer marks
 * the reply interrupted, since all of it was received.
 */
export function observeResponse(upstream: Response, protocol: Protocol, ctx: ExecutionContext,
  onFinish: (collector: OutputCollector, interrupted: boolean) => Promise<void>, filterCode = false): Response {
  if (!upstream.body) return upstream;
  const collector = new OutputCollector(protocol, filterCode);
  const sse = upstream.headers.get("content-type")?.includes("text/event-stream");
  const decoder = new TextDecoder();
  let json = "";
  let interrupted = false;
  const take = (bytes: Uint8Array) => {
    try {
      if (sse) collector.chunk(bytes);
      else if (!collector.truncated) {
        json += decoder.decode(bytes, { stream: true });
        if (json.length > 256000) { collector.truncated = true; collector.overflow = true; json = ""; }
      }
    } catch { collector.failed = true; }
  };
  const interrupt = () => { interrupted = true; };
  const Native = (globalThis as { IdentityTransformStream?: NativePassThrough }).IdentityTransformStream;
  const split = Native ? splitNative(upstream.body, Native, take, interrupt, ctx) : splitPortable(upstream.body, take, interrupt);
  ctx.waitUntil((async () => {
    try { await split.recorded; } catch { interrupted = true; }
    try {
      if (sse) collector.finish();
      else if (!collector.truncated) {
        collector.json(JSON.parse(json + decoder.decode()));
        collector.finish();
      }
    } catch { collector.failed = true; }
    await onFinish(collector, interrupted);
  })().catch(() => console.error("gateway exchange recording failed")));
  return new Response(split.body, { status: upstream.status, statusText: upstream.statusText, headers: upstream.headers });
}
