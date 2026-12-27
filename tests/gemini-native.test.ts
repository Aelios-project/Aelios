import { strict as assert } from "node:assert";
import { timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import worker from "../src/index";
import { invalidateSettingsCache } from "../src/gateway/config";
import { persistExchange, type GatewayExchange } from "../src/gateway/record";
import { validateSettings } from "../src/gateway/settings";
import { forgetRestRefusals } from "../src/gateway/upstream";
import { buildGeminiThinkingConfig, sanitizeGeminiSchema, toGeminiNativeRequest } from "../src/gemini/toNative";
import { mapGeminiUsage } from "../src/gemini/fromNative";
import { escapeJsonNonAscii } from "../src/gemini/upstream";
import { lexicalOverlapScore, shapeRecallQuery } from "../src/memory/queryShape";
import { classifyProvider } from "../src/proxy/resolveModel";

const GOOGLE = "https://generativelanguage.googleapis.com";
const OPENAI_BASE = `${GOOGLE}/v1beta/openai`;
const GATEWAY = `https://gateway.ai.cloudflare.com/v1/${"a".repeat(32)}/test`;
const GEMINI_MODEL = "gemini-4-neon";
const BYOK_MODEL = `google-ai-studio/${GEMINI_MODEL}`;
const NATIVE = { GEMINI_NATIVE_ENABLED: "true" };
const SIGNATURE = "opaque+/thought-signature==";
const GOOGLE_KEY = "test-google-key";
const CF_TOKEN = "test-cloudflare-token";
const CLIENT_KEY = "test-client-key";
const CHAT = { model: BYOK_MODEL, messages: [{ role: "user", content: "Hello" }] };
const normal = { candidates: [{ content: { parts: [{ text: "Hello there" }] }, finishReason: "STOP" }] };

let sqlite: DatabaseSync;
let env: any;
let calls: Array<{ url: string; headers: Headers; body: any; redirect?: RequestInit["redirect"] }>;
let pending: Promise<unknown>[];
let queue: GatewayExchange[];
const ctx = { waitUntil(promise: Promise<unknown>) { pending.push(promise); } } as ExecutionContext;
const fetchBeforeTest = globalThis.fetch;

function mockUpstream(respond: () => Response): void {
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(url), headers: new Headers(init?.headers), body, redirect: init?.redirect });
    return respond();
  };
}

function configure(address = GATEWAY, settings: Record<string, string> = NATIVE, models: string[] = []): void {
  invalidateSettingsCache();
  env.GATEWAY_CONFIG = JSON.stringify({ version: 3, upstream: { address }, settings,
    identities: [{ slug: "test", keys: ["CHATBOX_API_KEY"], models, codingFilter: false }] });
}

beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  for (const name of readdirSync("migrations").filter(name => name.endsWith(".sql")).sort()) {
    try { sqlite.exec(readFileSync(`migrations/${name}`, "utf8")); }
    catch (error) { if (!String(error).includes("fts5")) throw error; }
  }
  const db = {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      let args: SQLInputValue[] = [];
      return {
        bind(...values: SQLInputValue[]) { args = values; return this; },
        async first() { return statement.get(...args) ?? null; },
        async all() { return { results: statement.all(...args) }; },
        async run() { return { meta: { changes: statement.run(...args).changes } }; }
      };
    },
    async batch(statements: Array<{ run(): Promise<unknown> }>) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    }
  };
  (crypto.subtle as any).timingSafeEqual = (a: Uint8Array, b: Uint8Array) => timingSafeEqual(a, b);
  forgetRestRefusals();
  calls = [];
  pending = [];
  queue = [];
  env = {
    DB: db, CHATBOX_API_KEY: CLIENT_KEY, CLOUDFLARE_API_TOKEN: CF_TOKEN, GEMINI_API_KEY: GOOGLE_KEY,
    AI: { async run(model: string, input: { query: string; contexts: Array<{ text: string }> }) {
      if (!model.includes("reranker")) throw new Error("Embedding unavailable in test");
      const tokens = shapeRecallQuery({ query: input.query }).lexicalTokens;
      return { response: input.contexts.map(({ text }, id) => ({ id, score: lexicalOverlapScore(text, tokens) > 0 ? 0.9 : 0.01 })) };
    } },
    MEMORY_QUEUE: { async send(exchange: GatewayExchange) { queue.push(exchange); } }
  };
  configure();
  mockUpstream(() => Response.json(normal));
});

afterEach(() => {
  globalThis.fetch = fetchBeforeTest;
  sqlite.close();
});

async function send(body: Record<string, unknown> = CHAT, headers?: HeadersInit, path = "/v1/chat/completions") {
  const auth = new Headers(headers);
  auth.set("authorization", `Bearer ${CLIENT_KEY}`);
  auth.set("content-type", "application/json");
  const request = new Request(`https://aelios.test${path}`, { method: "POST", headers: auth, body: JSON.stringify(body) });
  const response = await worker.fetch(request, env, ctx);
  const text = await response.text();
  await Promise.all(pending);
  return { response, text };
}

function lastCall() {
  const call = calls.at(-1);
  assert.ok(call);
  return call;
}

function streaming(...events: unknown[]): Response {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(""));
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({ pull(controller) {
    if (offset >= bytes.length) { controller.close(); return; }
    controller.enqueue(bytes.subarray(offset, offset + 5));
    offset += 5;
  } });
  return new Response(body, { headers: { "content-type": "text/event-stream", "cf-aig-log-id": "test-log" } });
}

function chunks(text: string): any[] {
  const events = text.trimEnd().split("\n\n");
  assert.equal(events.pop(), "data: [DONE]");
  return events.map(event => {
    assert.ok(event.startsWith("data: "));
    return JSON.parse(event.slice(6));
  });
}

test("classifies Gemini on AI Studio and preserves other provider families", () => {
  assert.equal(classifyProvider("anthropic/claude-opus-4-6"), "anthropic");
  assert.equal(classifyProvider("claude-sonnet-4", { upstreamAddress: GOOGLE }), "anthropic");
  assert.equal(classifyProvider(BYOK_MODEL), "google-native");
  assert.equal(classifyProvider(`models/${GEMINI_MODEL}`, { upstreamAddress: OPENAI_BASE }), "google-native");
  assert.equal(classifyProvider(GEMINI_MODEL, { provider: " Google-AI-Studio " }), "google-native");
  for (const model of [GEMINI_MODEL, "openrouter/google/gemini-4-neon", "google-vertex-ai/gemini-4-neon", "openai/gpt-5"]) {
    assert.equal(classifyProvider(model), "openai-compatible");
  }
  assert.equal(classifyProvider("google-ai-studio/gemma-3-27b-it", { upstreamAddress: GOOGLE }), "openai-compatible");
  for (const upstreamAddress of ["http://generativelanguage.googleapis.com", "https://generativelanguage.googleapis.com.example.test",
    "https://generativelanguage.googleapis.com@relay.test", "https://generativelanguage.googleapis.com:8443"]) {
    assert.equal(classifyProvider(GEMINI_MODEL, { upstreamAddress }), "openai-compatible");
  }
});

test("disabled and ineligible requests keep their compatibility shape and credential", async () => {
  const cases: Array<{ address: string; model: string; settings: Record<string, string>; endpoint: string }> = [
    { address: GATEWAY, model: BYOK_MODEL, settings: { GEMINI_SAFETY_SETTINGS: "off" }, endpoint: `${GATEWAY}/compat` },
    { address: OPENAI_BASE, model: GEMINI_MODEL, settings: { GEMINI_NATIVE_ENABLED: "false" }, endpoint: OPENAI_BASE },
    { address: GATEWAY, model: "openrouter/google/gemini-4-neon", settings: NATIVE, endpoint: `${GATEWAY}/compat` },
    { address: GATEWAY, model: "openai/gpt-5", settings: NATIVE, endpoint: `${GATEWAY}/compat` },
    { address: GATEWAY, model: GEMINI_MODEL, settings: NATIVE, endpoint: `${GATEWAY}/compat` },
    { address: "https://relay.test/v1", model: BYOK_MODEL, settings: NATIVE, endpoint: "https://relay.test/v1" }
  ];
  const compatReply = ' {"choices":[{"message":{"content":"OK"},"finish_reason":"stop"}]} ';
  mockUpstream(() => new Response(compatReply, { headers: { "content-type": "application/json" } }));
  for (const { address, model, settings, endpoint } of cases) {
    configure(address, settings);
    const input = { ...CHAT, model, reasoning_effort: "high" };
    const { text, response } = await send({ ...input, top_k: 12, reasoning: { effort: "low" } });
    assert.equal(response.status, 200, model);
    assert.equal(text, compatReply);
    const call = lastCall();
    assert.equal(call.url, `${endpoint}/chat/completions`);
    assert.equal(call.headers.get("authorization"), `Bearer ${CF_TOKEN}`);
    assert.equal(call.headers.get("x-goog-api-key"), null);
    assert.deepEqual(call.body, input);
  }
});

test("the flag applies to Chat Completions only", async () => {
  const model = "anthropic/claude-opus-4-6";
  mockUpstream(() => Response.json({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }));
  const input = { ...CHAT, model, max_tokens: 128 };
  const { response } = await send(input, { "anthropic-beta": "example" }, "/v1/messages");
  assert.equal(response.status, 200);
  const call = lastCall();
  assert.equal(call.url, `https://api.cloudflare.com/client/v4/accounts/${"a".repeat(32)}/ai/v1/messages`);
  assert.equal(call.headers.get("anthropic-beta"), "example");
  assert.equal(call.headers.get("authorization"), `Bearer ${CF_TOKEN}`);
  assert.deepEqual(call.body, { ...input, model: "anthropic/claude-opus-4.6" });

  const { response: geminiMessages } = await send({ ...input, model: BYOK_MODEL }, {}, "/v1/messages");
  assert.equal(geminiMessages.status, 200);
  assert.equal(lastCall().url, `${GATEWAY}/google-ai-studio/v1/messages`);
  assert.deepEqual(lastCall().body, { ...input, model: GEMINI_MODEL });
});

test("uses the isolated Google secret for direct AI Studio before recording begins", async () => {
  configure(OPENAI_BASE, NATIVE, ["gemini-*"]);
  const model = `models/${GEMINI_MODEL}`;
  const body = { ...CHAT, model };
  const headers = { "x-goog-api-key": "caller-google", "cf-aig-authorization": "caller-cf", "openai-beta": "client-beta" };
  const direct = await send(body, headers);
  assert.equal(direct.response.status, 200);
  assert.equal(direct.response.headers.get("x-aelios-provider"), "google-ai-studio");
  assert.equal(JSON.parse(direct.text).model, model);
  assert.equal(lastCall().url, `${GOOGLE}/v1beta/models/${GEMINI_MODEL}:generateContent`);
  assert.deepEqual(Object.fromEntries(lastCall().headers), { accept: "application/json", "content-type": "application/json", "x-goog-api-key": GOOGLE_KEY });
  assert.equal(lastCall().redirect, "manual");
  delete env.CLOUDFLARE_API_TOKEN;
  assert.equal((await send(body)).response.status, 200);
  delete env.GEMINI_API_KEY;
  const rejected = await send({ ...body, messages: [{ role: "user", content: "Never forwarded" }] });
  assert.equal(rejected.response.status, 502);
  assert.match(JSON.parse(rejected.text).error.message, /GEMINI_API_KEY/);
  assert.equal(calls.length, 2);
  assert.equal(queue.length, 2);
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE content = 'Never forwarded'").get()?.n, 0);
});

test("translates recalled chat, signed tool history and inline images on the Cloudflare BYOK route", async () => {
  configure(GATEWAY, NATIVE, ["gemini-*"]);
  sqlite.prepare("INSERT INTO precious (id, namespace, content, created_at) VALUES (?, ?, ?, ?)")
    .run("test-note", "test", "项目使用 Cloudflare", "2026-01-01");
  const { response } = await send({ ...CHAT, messages: [
    { role: "system", content: "Follow the project rules." },
    { role: "developer", content: [{ type: "text", text: "Keep replies short." }] },
    { role: "user", content: "Look up the project." },
    { role: "assistant", content: null, tool_calls: [
      { id: "lookup-id", type: "function", function: { name: "lookup", arguments: '{"name":"project"}' },
        extra_content: { google: { thought_signature: SIGNATURE } } },
      { id: "check-id", type: "function", function: { name: "check", arguments: "{}" } }
    ] },
    { role: "tool", tool_call_id: "lookup-id", content: '{"found":true}' },
    { role: "tool", tool_call_id: "check-id", content: "checked" },
    { role: "assistant", content: "Found the project." },
    { role: "user", content: [{ type: "text", text: "项目用 Cloudflare 吗？" },
      { type: "image_url", image_url: { url: "data:image/png;base64,YW Jj" } }] }
  ], tools: [{ type: "function", function: { name: "lookup", description: "Find a project", parameters: {
    $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", additionalProperties: false,
    $defs: { unused: { type: "string" } }, properties: { name: { type: ["string", "null"], const: "project" },
      count: { type: "integer", exclusiveMinimum: 0 } }, required: ["name", "missing"]
  } } }, { type: "function", function: { name: "check" } }],
  tool_choice: { type: "function", function: { name: "lookup" } },
  temperature: 0, topP: 0.8, top_k: 12, max_tokens: 2048, stop: "<end>", reasoning: { effort: "xhigh" } },
  { "x-goog-api-key": "caller-google", "anthropic-beta": "caller-beta" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-aelios-memory"), "injected");
  assert.equal(response.headers.get("x-aelios-normalized"), "0");
  const call = lastCall();
  assert.equal(call.url, `${GATEWAY}/google-ai-studio/v1beta/models/${GEMINI_MODEL}:generateContent`);
  assert.equal(call.headers.get("cf-aig-authorization"), `Bearer ${CF_TOKEN}`);
  assert.equal(call.headers.get("x-goog-api-key"), null);
  assert.equal(call.headers.get("authorization"), null);
  assert.equal(call.headers.get("anthropic-beta"), null);
  assert.equal(call.body.messages, undefined);
  assert.equal(call.body.model, undefined);
  assert.equal(call.body.safetySettings, undefined);
  assert.deepEqual(call.body.systemInstruction, { parts: [{ text: "Follow the project rules." }, { text: "Keep replies short." }] });
  assert.deepEqual(call.body.contents.slice(0, 4), [
    { role: "user", parts: [{ text: "Look up the project." }] },
    { role: "model", parts: [
      { functionCall: { id: "lookup-id", name: "lookup", args: { name: "project" } }, thoughtSignature: SIGNATURE },
      { functionCall: { id: "check-id", name: "check", args: {} } }
    ] },
    { role: "user", parts: [
      { functionResponse: { id: "lookup-id", name: "lookup", response: { found: true } } },
      { functionResponse: { id: "check-id", name: "check", response: { result: "checked" } } }
    ] },
    { role: "model", parts: [{ text: "Found the project." }] }
  ]);
  const latest = call.body.contents.at(-1);
  assert.deepEqual(latest.parts.slice(0, 2), [{ text: "项目用 Cloudflare 吗？" }, { inlineData: { mimeType: "image/png", data: "YWJj" } }]);
  assert.match(latest.parts[2].text, /项目使用 Cloudflare/);
  assert.deepEqual(call.body.generationConfig, { temperature: 0, topP: 0.8, topK: 12, maxOutputTokens: 2048,
    stopSequences: ["<end>"], thinkingConfig: { thinkingLevel: "XHIGH" } });
  assert.deepEqual(call.body.tools, [{ functionDeclarations: [{ name: "lookup", description: "Find a project",
    parameters: { type: "OBJECT", properties: { name: { type: "STRING", nullable: true, enum: ["project"] },
      count: { type: "INTEGER" } }, required: ["name"] } }, { name: "check" }] }]);
  assert.deepEqual(call.body.toolConfig, { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["lookup"] } });
  assert.equal(queue[0].userText, "项目用 Cloudflare 吗？");
  assert.equal(queue[0].assistantText, "Hello there");
});

test("normalizes supported schema keywords without rewriting user property names", () => {
  assert.deepEqual(sanitizeGeminiSchema({ type: "object", properties: {
    additionalProperties: { oneOf: [{ type: "null" }, { type: "array", items: { type: "string", minLength: 1, $id: "local" } }] },
    value: { type: ["string", "number"] }
  } }), { type: "OBJECT", properties: {
    additionalProperties: { type: "ARRAY", items: { type: "STRING", minLength: 1 }, nullable: true },
    value: { anyOf: [{ type: "STRING" }, { type: "NUMBER" }] }
  } });
});

test("maps reasoning effort only to levels and budgets the model accepts", () => {
  assert.deepEqual(buildGeminiThinkingConfig("gemini-4-neon", "xhigh"), { thinkingLevel: "XHIGH" });
  assert.deepEqual(buildGeminiThinkingConfig("gemini-3-pro-preview", "low"), { thinkingLevel: "LOW" });
  assert.deepEqual(buildGeminiThinkingConfig("gemini-2.5-pro", "medium"), { thinkingBudget: 8192 });
  assert.deepEqual(buildGeminiThinkingConfig("gemini-2.5-flash", "none"), { thinkingBudget: 0 });
  assert.equal(buildGeminiThinkingConfig("gemini-3-pro-preview", "medium"), undefined);
  assert.equal(buildGeminiThinkingConfig("gemini-4-argon", "xhigh"), undefined);
  assert.equal(buildGeminiThinkingConfig("gemini-2.5-pro", "none"), undefined);
  assert.equal(buildGeminiThinkingConfig("gemini-2.0-flash", "high"), undefined);
  assert.equal(buildGeminiThinkingConfig("gemini-4-neon", "unknown"), undefined);
});

test("uses Google defaults for unset and sends five BLOCK_NONE settings only for off", async () => {
  configure(GATEWAY, { ...NATIVE, GEMINI_SAFETY_SETTINGS: "unset" });
  assert.equal((await send()).response.status, 200);
  assert.equal(Object.hasOwn(lastCall().body, "safetySettings"), false);
  configure(GATEWAY, { ...NATIVE, GEMINI_SAFETY_SETTINGS: " OFF " });
  assert.equal((await send()).response.status, 200);
  assert.deepEqual(lastCall().body.safetySettings, ["HARASSMENT", "HATE_SPEECH", "SEXUALLY_EXPLICIT", "DANGEROUS_CONTENT",
    "CIVIC_INTEGRITY"].map(category => ({ category: `HARM_CATEGORY_${category}`, threshold: "BLOCK_NONE" })));
  assert.deepEqual(validateSettings({ GEMINI_SAFETY_SETTINGS: "UNSET" }), { GEMINI_SAFETY_SETTINGS: "unset" });
  assert.throws(() => validateSettings({ GEMINI_SAFETY_SETTINGS: "disabled" }), /GEMINI_SAFETY_SETTINGS/);
});

test("escapes non-ASCII JSON characters without changing the parsed value", () => {
  const value = { text: "项目用 Cloudflare 吗？🎉", plain: "ascii only", nested: ["café", ""] };
  const escaped = escapeJsonNonAscii(JSON.stringify(value));
  assert.ok([...escaped].every(char => char.charCodeAt(0) < 128));
  assert.deepEqual(JSON.parse(escaped), value);
  const ascii = JSON.stringify({ text: "plain" });
  assert.equal(escapeJsonNonAscii(ascii), ascii);
});

test("sends the native request with Unicode escapes only when the escape setting is on", async () => {
  const raw: string[] = [];
  globalThis.fetch = async (_url, init) => {
    raw.push(String(init?.body));
    return Response.json(normal);
  };
  const input = { ...CHAT, messages: [{ role: "user", content: "项目用 Cloudflare 吗？" }] };
  configure(GATEWAY, { ...NATIVE, GEMINI_WIRE_ESCAPE: "true" });
  assert.equal((await send(input)).response.status, 200);
  assert.equal(raw.length, 1);
  assert.ok([...raw[0]].every(char => char.charCodeAt(0) < 128));
  assert.ok(raw[0].includes("\\u9879\\u76ee"));
  assert.ok(JSON.stringify(JSON.parse(raw[0])).includes("项目用 Cloudflare 吗？"));
  configure(GATEWAY, NATIVE);
  assert.equal((await send(input)).response.status, 200);
  assert.equal(raw.length, 2);
  assert.ok(raw[1].includes("项目用 Cloudflare 吗？"));
});

const usageMetadata = { promptTokenCount: 19, cachedContentTokenCount: 8, candidatesTokenCount: 12,
  thoughtsTokenCount: 5, toolUsePromptTokenCount: 3, totalTokenCount: 39 };
const usage = { prompt_tokens: 19, completion_tokens: 12, total_tokens: 39,
  prompt_tokens_details: { cached_tokens: 8 }, completion_tokens_details: { reasoning_tokens: 5 } };

test("returns all non-streaming choices and replays the exact signature from the tool response", async () => {
  mockUpstream(() => Response.json({ responseId: "native-response", candidates: [
    { index: 0, content: { parts: [{ thought: true, text: "hidden", thoughtSignature: "thought-only" },
      { text: "Looking " }, { text: "up" }, { functionCall: { name: "lookup", args: { query: "sky" } }, thoughtSignature: SIGNATURE }] },
      finishReason: "STOP" },
    { index: 1, content: { parts: [{ text: "second" }] }, finishReason: "MAX_TOKENS" }
  ], usageMetadata }));
  const { response, text } = await send();
  assert.equal(response.status, 200);
  const result = JSON.parse(text);
  assert.equal(result.id, "chatcmpl-native-response");
  assert.equal(result.object, "chat.completion");
  assert.equal(result.model, BYOK_MODEL);
  assert.deepEqual(result.usage, usage);
  const { choices } = result;
  assert.deepEqual(choices.map((choice: any) => [choice.index, choice.message.content, choice.finish_reason]),
    [[0, "Looking up", "tool_calls"], [1, "second", "length"]]);
  assert.doesNotMatch(text, /hidden|thought-only/);
  const message = choices[0].message;
  const call = message.tool_calls[0];
  assert.match(call.id, /^call_/);
  assert.deepEqual(call.extra_content, { google: { thought_signature: SIGNATURE } });
  assert.deepEqual(JSON.parse(call.function.arguments), { query: "sky" });
  await send({ ...CHAT, messages: [...CHAT.messages, message, { role: "tool", tool_call_id: call.id, content: "found" }] });
  assert.deepEqual(lastCall().body.contents[1].parts[1], {
    functionCall: { id: call.id, name: "lookup", args: { query: "sky" } }, thoughtSignature: SIGNATURE
  });
  assert.deepEqual(lastCall().body.contents[2].parts[0], { functionResponse: { id: call.id, name: "lookup", response: { result: "found" } } });
  const { totalTokenCount, ...partial } = usageMetadata;
  assert.equal(mapGeminiUsage(partial).total_tokens, totalTokenCount);
});

test("passes the original signature rejection status, headers and body through without retrying", async () => {
  const raw = ' {"error":{"code":400,"message":"Invalid thoughtSignature for the functionCall part.","status":"INVALID_ARGUMENT"}}\n';
  mockUpstream(() => new Response(raw, { status: 400, statusText: "Bad Request", headers: { "content-type": "application/json; charset=utf-8" } }));
  const { response, text } = await send({ ...CHAT, stream: true });
  assert.equal(response.status, 400);
  assert.equal(response.statusText, "Bad Request");
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(text, raw);
  assert.equal(calls.length, 1);
});

test("streams candidate deltas, tool signatures, finish reasons and final usage incrementally", async () => {
  configure(GATEWAY, NATIVE, ["gemini-*"]);
  mockUpstream(() => streaming(
    { responseId: "stream-id", usageMetadata: { promptTokenCount: 19 }, candidates: [
      { index: 0, content: { parts: [{ thought: true, text: "hidden", thoughtSignature: "thought-only" }, { text: "你🌿" }] } },
      { index: 1, content: { parts: [{ text: "second" }] } }
    ] },
    { candidates: [{ index: 0, content: { parts: [{ text: "好" },
      { functionCall: { id: "lookup-call", name: "lookup", args: { q: "门" } }, thoughtSignature: SIGNATURE },
      { functionCall: { id: "check-call", name: "check" } }] } }] },
    { candidates: [{ index: 1, finishReason: "MAX_TOKENS" }, { index: 0, finishReason: "STOP" }] },
    { usageMetadata }
  ));
  const { response, text } = await send({ ...CHAT, stream: true });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
  assert.equal(response.headers.get("cf-aig-log-id"), "test-log");
  assert.equal(lastCall().url, `${GATEWAY}/google-ai-studio/v1beta/models/${GEMINI_MODEL}:streamGenerateContent?alt=sse`);
  assert.equal(lastCall().headers.get("accept"), "text/event-stream");
  const frames = chunks(text);
  assert.ok(frames.every(chunk => chunk.id === "chatcmpl-stream-id" && chunk.object === "chat.completion.chunk" && chunk.model === BYOK_MODEL));
  assert.deepEqual(frames.at(-1).usage, usage);
  assert.deepEqual(frames.at(-1).choices, []);
  const choices = frames.flatMap(frame => frame.choices);
  assert.deepEqual(choices.filter(choice => choice.delta.role).map(choice => [choice.index, choice.delta.role]), [[0, "assistant"], [1, "assistant"]]);
  assert.deepEqual(choices.filter(choice => choice.finish_reason).map(choice => [choice.index, choice.finish_reason]), [[1, "length"], [0, "tool_calls"]]);
  assert.deepEqual(choices.filter(choice => choice.delta.content).map(choice => [choice.index, choice.delta.content]), [[0, "你🌿"], [1, "second"], [0, "好"]]);
  const calls = choices.flatMap(choice => choice.delta.tool_calls ?? []);
  assert.deepEqual(calls, [
    { index: 0, id: "lookup-call", type: "function", function: { name: "lookup", arguments: '{"q":"门"}' },
      extra_content: { google: { thought_signature: SIGNATURE } } },
    { index: 1, id: "check-call", type: "function", function: { name: "check", arguments: "{}" } }
  ]);
  assert.equal(text.match(/thought_signature/g)?.length, 1);
  assert.doesNotMatch(text, /thought-only|hidden/);
  assert.equal(queue[0].completion, "complete");
  assert.match(queue[0].assistantText, /你🌿好/);
  assert.doesNotMatch(queue[0].assistantText, /second|hidden|signature/);
});

test("honors explicit usage opt-out and leaves a stream without a terminal choice incomplete", async () => {
  configure(OPENAI_BASE, NATIVE, ["gemini-*"]);
  mockUpstream(() => streaming({ candidates: [{ content: { parts: [{ text: "partial" }] } }], usageMetadata }));
  const { response, text } = await send({ ...CHAT, model: GEMINI_MODEL, stream: true, stream_options: { include_usage: false } });
  assert.equal(response.status, 200);
  assert.equal(lastCall().url, `${GOOGLE}/v1beta/models/${GEMINI_MODEL}:streamGenerateContent?alt=sse`);
  const frames = chunks(text);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].choices[0].finish_reason, null);
  assert.equal(frames[0].usage, undefined);
  assert.equal(queue[0].completion, "incomplete");
});

test("preserves prompt and candidate block reasons without recording a normal empty reply", async () => {
  configure(GATEWAY, NATIVE, ["gemini-*"]);
  const blocks = ["SAFETY", "RECITATION", "PROHIBITED_CONTENT"].map(reason => ({
    native: { candidates: [{ finishReason: reason, finishMessage: "Generation stopped", safetyRatings: [{ blocked: true }] }] },
    metadata: { finish_reason: reason, finish_message: "Generation stopped", safety_ratings: [{ blocked: true }] }
  }));
  const cases = [...blocks, { native: { candidates: [], promptFeedback: { blockReason: "PROHIBITED_CONTENT" } },
    metadata: { block_reason: "PROHIBITED_CONTENT" } }];
  for (const [index, { native, metadata }] of cases.entries()) {
    for (const stream of [false, true]) {
      mockUpstream(() => stream ? streaming(native) : Response.json(native));
      const { text, response } = await send({ ...CHAT, stream, messages: [{ role: "user", content: `Request ${index}` }] });
      assert.equal(response.status, 200);
      const result = stream ? chunks(text).at(-1) : JSON.parse(text);
      assert.equal(result.choices[0].finish_reason, "content_filter");
      assert.deepEqual(result.provider_metadata.google, metadata);
      if (stream) assert.equal(result.choices[0].delta.content, undefined);
      else assert.equal(result.choices[0].message.content, null);
      const exchange = queue.at(-1);
      assert.ok(exchange);
      assert.equal(exchange.completion, "incomplete");
      assert.equal(exchange.assistantText, "");
      await persistExchange(env, exchange);
    }
  }
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM gateway_exchanges WHERE completion_status = 'incomplete'").get()?.n, 8);
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE role = 'assistant'").get()?.n, 0);
});

test("a refused native Gemini call is logged with Google's code and status, and passed on unchanged", async () => {
  const raw = '{"error":{"code":400,"message":"User location is not supported for the API use.","status":"FAILED_PRECONDITION"}}';
  mockUpstream(() => new Response(raw, { status: 400, headers: { "content-type": "application/json", "cf-aig-log-id": "log_g" } }));
  const original = console.warn;
  const lines: unknown[] = [];
  console.warn = (...args: unknown[]) => { if (args[0] === "upstream call failed") lines.push(args[1]); };
  let result: Awaited<ReturnType<typeof send>>;
  try { result = await send({ ...CHAT, stream: true }); } finally { console.warn = original; }
  assert.equal(result.response.status, 400);
  assert.equal(result.text, raw);
  assert.deepEqual(lines, [{ provider: "google-ai-studio", model: GEMINI_MODEL, stage: "response", status: 400, code: "400",
    type: "FAILED_PRECONDITION", message_hint: "region", message_chars: 47, aig_log_id: "log_g" }]);
  assert.ok(!JSON.stringify(lines).includes(GOOGLE_KEY) && !JSON.stringify(lines).includes(CLIENT_KEY));
});

test("a recording and a video in a user message reach Gemini, whichever way a chat client writes them", () => {
  const { contents } = toGeminiNativeRequest({
    model: "google-ai-studio/gemini-4-hydrogen",
    messages: [{ role: "user", content: [
      { type: "text", text: "听听" },
      { type: "input_audio", input_audio: { data: "YWJj", format: "wav" } },
      { type: "input_audio", input_audio: { data: "YWJj", format: "mp3" } },
      { type: "image_url", image_url: { url: "data:video/mp4;base64,YWJj" } },
      { type: "video_url", video_url: { url: "data:video/webm;base64,YWJj" } },
      { type: "input_audio", input_audio: { format: "wav" } },
      { type: "video_url", video_url: { url: "https://example.com/a.mp4" } }
    ] }]
  }, { nativeModel: "gemini-4-hydrogen", safetyMode: "unset" });
  assert.deepEqual(contents.at(-1)?.parts, [
    { text: "听听" },
    { inlineData: { mimeType: "audio/wav", data: "YWJj" } },
    { inlineData: { mimeType: "audio/mpeg", data: "YWJj" } },
    { inlineData: { mimeType: "video/mp4", data: "YWJj" } },
    { inlineData: { mimeType: "video/webm", data: "YWJj" } }
  ]);
});
