import { strict as assert } from "node:assert";
import { test } from "node:test";
import { carriesNothingRecorded, observeResponse, OutputCollector, topLevelModel } from "../src/gateway/record";
import { splitSseEvents } from "../src/utils/sseParser";
import type { Protocol } from "../src/gateway/config";

// observeResponse now tees the reply and records from the copy after (or while) it streams, and OutputCollector skips
// JSON.parse for events that cannot change the record. These tests hold both changes to the old results: the
// old observeResponse is kept below as the reference (a ReadableStream wrapper that fed every network chunk to a
// collector parsing every event), and each fixture is run through both.

const enc = new TextEncoder();
type Record = { text: string; model: string; complete: boolean; failed: boolean; truncated: boolean; overflow: boolean;
  hasRecordedTool: boolean; spoken: string; workCalls: number; interrupted: boolean };
const snapshot = (out: OutputCollector, interrupted: boolean): Record => ({ text: out.text, model: out.model, complete: out.complete,
  failed: out.failed, truncated: out.truncated, overflow: out.overflow, hasRecordedTool: out.hasRecordedTool, spoken: out.spoken,
  workCalls: out.workCalls, interrupted });

/** The observeResponse this change replaced, verbatim except that its collector parses every event. */
function legacyObserve(upstream: Response, protocol: Protocol, ctx: ExecutionContext,
  onFinish: (collector: OutputCollector, interrupted: boolean) => Promise<void>, filterCode = false): Response {
  if (!upstream.body) return upstream;
  const reader = upstream.body.getReader();
  const collector = new OutputCollector(protocol, filterCode, true);
  const sse = upstream.headers.get("content-type")?.includes("text/event-stream");
  const decoder = new TextDecoder();
  let json = "";
  let done = false;
  const finish = (interrupted: boolean) => {
    if (done) return;
    done = true;
    try {
      if (sse) collector.finish();
      else if (!collector.truncated) {
        collector.json(JSON.parse(json + decoder.decode()));
        collector.finish();
      }
    } catch { collector.failed = true; }
    ctx.waitUntil(onFinish(collector, interrupted).catch(() => console.error("gateway exchange recording failed")));
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const item = await reader.read();
        if (item.done) { finish(false); controller.close(); return; }
        try {
          if (sse) collector.chunk(item.value);
          else if (!collector.truncated) {
            json += decoder.decode(item.value, { stream: true });
            if (json.length > 256000) { collector.truncated = true; collector.overflow = true; json = ""; }
          }
        } catch { collector.failed = true; }
        controller.enqueue(item.value);
      } catch (error) { finish(true); controller.error(error); }
    },
    async cancel(reason) { finish(true); await reader.cancel(reason); }
  });
  return new Response(stream, { status: upstream.status, statusText: upstream.statusText, headers: upstream.headers });
}

/** One network chunk per event (or per `split` bytes), optionally failing after `failAfter` chunks. */
function source(chunks: string[], { failAfter, split }: { failAfter?: number; split?: number } = {}): ReadableStream<Uint8Array> {
  let pieces = chunks.map((c) => enc.encode(c));
  if (split) {
    const all = enc.encode(chunks.join(""));
    pieces = [];
    for (let i = 0; i < all.length; i += split) pieces.push(all.slice(i, i + split));
  }
  let i = 0;
  return new ReadableStream({
    async pull(c) {
      await new Promise((r) => setImmediate(r));
      if (failAfter !== undefined && i >= failAfter) { c.error(new Error("upstream connection reset")); return; }
      if (i < pieces.length) c.enqueue(pieces[i++]); else c.close();
    }
  });
}

async function runBoth(make: () => ReadableStream<Uint8Array>, protocol: Protocol, sse: boolean, filterCode: boolean, status = 200) {
  const results: { body: string; error: boolean; record: Record }[] = [];
  for (const observe of [legacyObserve, observeResponse]) {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); } } as unknown as ExecutionContext;
    let record: Record | undefined;
    const upstream = new Response(make(), { status, headers: { "content-type": sse ? "text/event-stream" : "application/json", "x-upstream": "kept" } });
    const response = observe(upstream, protocol, ctx, async (out, interrupted) => { record = snapshot(out, interrupted); }, filterCode);
    assert.equal(response.headers.get("x-upstream"), "kept");
    assert.equal(response.status, status);
    // Read piece by piece so that, when upstream fails, the bytes the client got before the failure are compared too.
    let body = ""; let error = false;
    assert.ok(response.body);
    const reader = response.body.getReader();
    const dec = new TextDecoder();
    try { for (;;) { const { done, value } = await reader.read(); if (done) break; body += dec.decode(value, { stream: true }); } }
    catch { error = true; }
    while (pending.length) await Promise.all(pending.splice(0));
    assert.ok(record, "onFinish ran");
    results.push({ body, error, record });
  }
  return { legacy: results[0], current: results[1] };
}

const sse = (data: unknown, event?: string) => `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
const pieces = (n: number, text: (i: number) => string) => Array.from({ length: n }, (_, i) => text(i));

function chatStream(opts: { reasoning?: number; text?: string[]; tools?: boolean; finish?: string | null; lastModel?: string }): string[] {
  const out: string[] = [];
  const chunk = (delta: unknown, finish: string | null = null, model = "deepseek/deepseek-v4-pro") =>
    sse({ id: "gen-1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }] });
  for (let i = 0; i < (opts.reasoning ?? 0); i++) out.push(chunk({ role: "assistant", content: null, reasoning_content: `想${i}` }));
  for (const t of opts.text ?? []) out.push(chunk({ content: t }));
  if (opts.tools) {
    out.push(chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "send_message", arguments: "" } }] }));
    out.push(chunk({ tool_calls: [{ index: 0, function: { arguments: "{\"text\":" } }] }));
    out.push(chunk({ tool_calls: [{ index: 0, function: { arguments: "\"好\"}" } }] }));
    out.push(chunk({ tool_calls: [{ index: 1, id: "call_2", type: "function", function: { name: "run_shell", arguments: "{\"cmd\":\"ls\"}" } }] }));
  }
  if (opts.finish !== undefined) out.push(chunk({}, opts.finish));
  if (opts.lastModel) out.push(chunk({ content: null, reasoning_content: "尾" }, null, opts.lastModel));
  out.push("data: [DONE]\n\n");
  return out;
}

function messagesStream(opts: { thinking?: number; text?: string[]; tool?: boolean; stop?: string; ping?: boolean; error?: boolean }): string[] {
  const e = (type: string, data: object) => sse({ type, ...data }, type);
  const out = [e("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-4-5", content: [], usage: { input_tokens: 9 } } })];
  if (opts.ping) out.push(e("ping", {}));
  out.push(e("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }));
  for (let i = 0; i < (opts.thinking ?? 0); i++) out.push(e("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: i % 7 ? `想想${i}` : "quoted \"type\":\"text_delta\" inside" } }));
  out.push(e("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "s".repeat(300) } }), e("content_block_stop", { index: 0 }));
  out.push(e("content_block_start", { index: 1, content_block: { type: "text", text: "" } }));
  for (const t of opts.text ?? []) out.push(e("content_block_delta", { index: 1, delta: { type: "text_delta", text: t } }));
  out.push(e("content_block_stop", { index: 1 }));
  if (opts.tool) {
    out.push(e("content_block_start", { index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "Bash", input: {} } }));
    out.push(e("content_block_delta", { index: 2, delta: { type: "input_json_delta", partial_json: "{\"command\":" } }));
    out.push(e("content_block_delta", { index: 2, delta: { type: "input_json_delta", partial_json: "\"ls -la\"}" } }));
    out.push(e("content_block_stop", { index: 2 }));
  }
  if (opts.error) out.push(e("error", { error: { type: "overloaded_error", message: "Overloaded" } }));
  out.push(e("message_delta", { delta: { stop_reason: opts.stop ?? "end_turn" }, usage: { output_tokens: 10 } }));
  if (!opts.error) out.push(e("message_stop", {}));
  return out;
}

function responsesStream(opts: { reasoning?: number; text?: string[]; tool?: boolean; status?: string }): string[] {
  const out: string[] = [sse({ type: "response.created", response: { id: "resp_1", status: "in_progress", model: "gpt-5" } })];
  for (let i = 0; i < (opts.reasoning ?? 0); i++) out.push(sse({ type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, delta: `思${i}` }));
  for (const t of opts.text ?? []) out.push(sse({ type: "response.output_text.delta", item_id: "msg_1", output_index: 1, delta: t }));
  const output: unknown[] = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: (opts.text ?? []).join("") }] }];
  if (opts.tool) {
    out.push(sse({ type: "response.output_item.added", output_index: 2, item: { type: "function_call", name: "send_message", arguments: "" } }));
    out.push(sse({ type: "response.function_call_arguments.delta", output_index: 2, delta: "{\"text\":\"好\"}" }));
    output.push({ type: "function_call", name: "send_message", arguments: "{\"text\":\"好\"}" });
  }
  if (opts.status) out.push(sse({ type: `response.${opts.status}`, response: { status: opts.status, model: "gpt-5-2025", output } }));
  return out;
}

const words = (n: number) => pieces(n, (i) => ["你好", "，", "今天", "```js\nconst a = 1;\n```", "的", "天气", "。", "<b>", "很好"][i % 9]);

const crlf = (chunks: string[]) => chunks.map((c) => c.replace(/\n/g, "\r\n"));

const fixtures: Array<{ name: string; protocol: Protocol; chunks: string[]; sse?: boolean; failAfter?: number; split?: number; status?: number }> = [
  { name: "chat with reasoning, text and tool calls", protocol: "chat", chunks: chatStream({ reasoning: 300, text: words(40), tools: true, finish: "tool_calls" }) },
  { name: "chat stopped by length", protocol: "chat", chunks: chatStream({ reasoning: 20, text: words(10), finish: "length" }) },
  { name: "chat ending on a reasoning chunk with another model", protocol: "chat", chunks: chatStream({ reasoning: 5, text: words(3), lastModel: "other/model" }) },
  { name: "chat without a finish", protocol: "chat", chunks: chatStream({ reasoning: 10, text: words(5) }) },
  { name: "chat over the text limit", protocol: "chat", chunks: chatStream({ reasoning: 10, text: pieces(400, () => "很长的回复内容。"), finish: "stop" }) },
  { name: "messages with thinking, ping and a tool", protocol: "messages", chunks: messagesStream({ thinking: 400, text: words(30), tool: true, ping: true }) },
  { name: "messages refused", protocol: "messages", chunks: messagesStream({ thinking: 5, text: words(2), stop: "refusal" }) },
  { name: "messages with an error event", protocol: "messages", chunks: messagesStream({ thinking: 5, text: words(2), error: true }) },
  { name: "messages with one event over 128000 characters", protocol: "messages", chunks: messagesStream({ thinking: 3, text: ["x".repeat(140000), "后面"] }) },
  { name: "messages split at arbitrary byte boundaries", protocol: "messages", chunks: messagesStream({ thinking: 50, text: words(20), tool: true }), split: 7 },
  { name: "messages upstream reset mid-stream", protocol: "messages", chunks: messagesStream({ thinking: 30, text: words(20) }), failAfter: 45 },
  { name: "responses with reasoning, text and a tool", protocol: "responses", chunks: responsesStream({ reasoning: 200, text: words(20), tool: true, status: "completed" }) },
  { name: "responses incomplete", protocol: "responses", chunks: responsesStream({ reasoning: 5, text: words(5), status: "incomplete" }) },
  { name: "chat JSON (not SSE)", protocol: "chat", sse: false, chunks: [JSON.stringify({ model: "m1", choices: [{ index: 0, message: { content: "整段回复", tool_calls: [{ function: { name: "send_message", arguments: "{\"text\":\"嗨\"}" } }] }, finish_reason: "stop" }] })], split: 5 },
  { name: "messages JSON (not SSE)", protocol: "messages", sse: false, chunks: [JSON.stringify({ model: "claude", content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "回复" }], stop_reason: "end_turn" })] },
  { name: "responses JSON (not SSE)", protocol: "responses", sse: false, chunks: [JSON.stringify({ model: "gpt", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "好的" }] }] })] },
  { name: "JSON over 256000 characters", protocol: "chat", sse: false, chunks: [JSON.stringify({ model: "m", choices: [{ index: 0, message: { content: "y".repeat(300000) }, finish_reason: "stop" }] })], split: 65536 },
  { name: "JSON upstream reset", protocol: "chat", sse: false, chunks: ["{\"model\":\"m\",\"choi", "ces\":[]}"], failAfter: 1 },
  { name: "messages with CRLF line ends", protocol: "messages", chunks: crlf(messagesStream({ thinking: 40, text: words(20), tool: true, ping: true })) },
  { name: "chat with CRLF line ends split at arbitrary bytes", protocol: "chat", chunks: crlf(chatStream({ reasoning: 30, text: words(20), tools: true, finish: "stop" })), split: 5 },
  { name: "messages with LF and CRLF events mixed", protocol: "messages", chunks: messagesStream({ thinking: 30, text: words(20) }).map((c, i) => i % 3 ? c : c.replace(/\n/g, "\r\n")) },
  { name: "chat upstream reset after text", protocol: "chat", chunks: chatStream({ reasoning: 5, text: words(30), finish: "stop" }), failAfter: 25 },
  { name: "400 with a JSON error body", protocol: "chat", sse: false, status: 400, chunks: [JSON.stringify({ error: { message: "max_tokens too large", type: "invalid_request_error" } })] },
  { name: "messages 529 with an SSE error event", protocol: "messages", status: 529, chunks: [sse({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, "error")] }
];

for (const fixture of fixtures) {
  for (const filterCode of [false, true]) {
    test(`record after stream matches the per-chunk reading: ${fixture.name}${filterCode ? " (code filter)" : ""}`, async () => {
      const { legacy, current } = await runBoth(() => source(fixture.chunks, fixture), fixture.protocol, fixture.sse !== false, filterCode, fixture.status);
      assert.equal(current.error, legacy.error);
      assert.equal(current.body, legacy.body, "the client got the same bytes (up to the failure, if upstream failed)");
      if (!legacy.error) assert.equal(current.body, fixture.chunks.join(""), "client bytes unchanged");
      assert.deepEqual(current.record, legacy.record);
    });
  }
}

test("blocks of 64 KiB give the same record as one chunk per event, with and without parsing every event", () => {
  for (const [protocol, chunks] of [["chat", chatStream({ reasoning: 2000, text: words(200), tools: true, finish: "stop" })],
    ["messages", messagesStream({ thinking: 3000, text: words(200), tool: true, ping: true })],
    ["responses", responsesStream({ reasoning: 2000, text: words(100), tool: true, status: "completed" })]] as const) {
    for (const filterCode of [false, true]) {
      const reference = new OutputCollector(protocol, filterCode, true);
      for (const c of chunks) reference.chunk(enc.encode(c));
      reference.finish();
      const blocks = new OutputCollector(protocol, filterCode);
      const all = enc.encode(chunks.join(""));
      assert.ok(all.length > 3 * 65536, "the fixture spans several blocks");
      for (let i = 0; i < all.length; i += 65536) blocks.chunk(all.slice(i, i + 65536));
      blocks.finish();
      assert.deepEqual(snapshot(blocks, false), snapshot(reference, false), `${protocol} filterCode=${filterCode}`);
    }
  }
});

test("only events that cannot change the record skip JSON.parse", () => {
  const skip = (protocol: Protocol, data: unknown) => carriesNothingRecorded(protocol, typeof data === "string" ? data : JSON.stringify(data));
  assert.equal(skip("chat", { model: "m", choices: [{ index: 0, delta: { content: null, reasoning_content: "x" }, finish_reason: null }] }), true);
  assert.equal(skip("chat", '{"choices":[{"index":0,"delta":{"content" : null,"reasoning":"x"},"finish_reason" : null}]}'), true);
  assert.equal(skip("chat", { choices: [{ index: 0, delta: { content: "" } }] }), false);
  assert.equal(skip("chat", { choices: [{ index: 0, delta: { tool_calls: [] } }] }), false);
  assert.equal(skip("chat", { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }), false);
  assert.equal(skip("chat", { error: { message: "x" } }), false);
  // A quoted word is text, not a key: its quotes are escaped, so it does not make the event an error.
  assert.equal(skip("chat", { choices: [{ index: 0, delta: { reasoning_content: "the word \"error\" quoted" } }] }), true);
  assert.equal(skip("messages", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "x" } }), true);
  assert.equal(skip("messages", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "x" } }), true);
  assert.equal(skip("messages", { type: "ping" }), true);
  assert.equal(skip("messages", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "\"type\":\"thinking_delta\"" } }), false);
  assert.equal(skip("messages", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }), false);
  assert.equal(skip("messages", { type: "error", error: { type: "overloaded_error" } }), false);
  assert.equal(skip("responses", { type: "response.reasoning_summary_text.delta", delta: "x" }), true);
  assert.equal(skip("responses", { type: "response.reasoning_text.delta", delta: "x" }), true);
  assert.equal(skip("responses", { type: "response.output_text.delta", delta: "response.reasoning_text.delta" }), false);
  // An unrecorded type in a structural position inside an event that is recorded is not enough to skip it: the
  // recorded type is in the text too. (A proxy may put a whole tool input in content_block_start.)
  assert.equal(skip("messages", { type: "content_block_start", index: 2, content_block: { type: "tool_use", name: "Bash", input: { type: "ping" } } }), false);
  assert.equal(skip("messages", { type: "message_start", message: { model: "m", content: [{ type: "thinking_delta" }] } }), false);
  assert.equal(skip("messages", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "x", extra: { type: "signature_delta" } } }), false);
  assert.equal(skip("messages", { type: "message_delta", delta: { stop_reason: "end_turn", note: { type: "ping" } } }), false);
  assert.equal(skip("messages", { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "", x: { type: "ping" } } }), false);
  assert.equal(skip("responses", { type: "response.completed", response: { output: [{ type: "response.reasoning_text.delta" }] } }), false);
});

test("a skipped event's model is read off its text exactly as JSON.parse would give it", () => {
  assert.equal(topLevelModel('{"id":"g","model":"a","choices":[]}'), "string");
  assert.equal(topLevelModel('{"choices":[{"delta":{"model":"nested"}}]}'), "none");
  assert.equal(topLevelModel('{"model":3,"x":1}'), "none");
  assert.equal(topLevelModel('{"model" :  "a"}'), "string");
  assert.equal(topLevelModel('{"note":"say \\"model\\": here","choices":[]}'), "none");
  assert.equal(topLevelModel('{"a\\"model":"x"}'), "none");
  assert.equal(topLevelModel('{"model":"a","model":"b"}'), "unsure");
  assert.equal(topLevelModel('{"x":{"model":"n"},"model":"top"}'), "string");
  assert.equal(topLevelModel('{"x":"}{","model":"top"}'), "string");
  assert.equal(topLevelModel('{"choices":[]}'), "none");
  for (const raw of ['{"id":"g","model":"a","choices":[]}', '{"choices":[{"delta":{"model":"nested"}}]}', '{"model":3}',
    '{"x":{"model":"n"},"model":"top"}', '{"note":"\\\\","model":"m"}']) {
    const parsed = JSON.parse(raw).model;
    assert.equal(topLevelModel(raw), typeof parsed === "string" ? "string" : "none", raw);
  }
});

const parsedAndSkipped = (protocol: Protocol, events: string[]) => {
  const all = new OutputCollector(protocol, false, true);
  const skip = new OutputCollector(protocol);
  for (const c of [all, skip]) { for (const e of events) c.chunk(enc.encode(e)); c.finish(); }
  return { parsed: snapshot(all, false), skipped: snapshot(skip, false) };
};

test("a skipped event with the model only nested does not hide the top-level model of an earlier one", () => {
  const chunk = (o: object) => sse({ object: "chat.completion.chunk", ...o });
  const { parsed, skipped } = parsedAndSkipped("chat", [
    chunk({ model: "real/model", choices: [{ index: 0, delta: { content: "你好" }, finish_reason: null }] }),
    chunk({ model: "later/model", choices: [{ index: 0, delta: { content: null, reasoning: "想" }, finish_reason: null }] }),
    chunk({ choices: [{ index: 0, delta: { content: null, reasoning: "想", model: "nested/model" }, finish_reason: null }] }),
    "data: [DONE]\n\n"]);
  assert.equal(parsed.model, "later/model");
  assert.deepEqual(skipped, parsed);
});

test("a malformed skipped event that only looks like it names a model falls back to the one before, as parsing each did", () => {
  const chunk = (o: object) => sse({ object: "chat.completion.chunk", ...o });
  const { parsed, skipped } = parsedAndSkipped("chat", [
    chunk({ model: "real/model", choices: [{ index: 0, delta: { content: "你好" }, finish_reason: null }] }),
    chunk({ model: "valid/skipped", choices: [{ index: 0, delta: { content: null, reasoning: "想" }, finish_reason: null }] }),
    'data: {"model":"broken/model","choices":[{"index":0,"delta":{"content":null,"reasoning":"想"}}]\n\n',
    "data: [DONE]\n\n"]);
  assert.equal(parsed.model, "valid/skipped");
  assert.deepEqual(skipped, parsed);
});

test("a model set by a parsed event (message_start, a JSON body) replaces an earlier skipped one", () => {
  const { parsed, skipped } = parsedAndSkipped("messages", [
    sse({ type: "ping", model: "old-model" }, "ping"),
    sse({ type: "message_start", message: { id: "m", model: "claude-new", content: [] } }, "message_start"),
    sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "好" } }, "content_block_delta"),
    sse({ type: "message_stop" }, "message_stop")]);
  assert.equal(parsed.model, "claude-new");
  assert.deepEqual(skipped, parsed);
  const responses = parsedAndSkipped("responses", [
    sse({ type: "response.reasoning_text.delta", model: "old", delta: "x" }),
    sse({ type: "response.completed", response: { status: "completed", model: "gpt-final", output: [] } })]);
  assert.equal(responses.parsed.model, "gpt-final");
  assert.deepEqual(responses.skipped, responses.parsed);
});

test("a client that leaves mid-stream cancels upstream and the part received is recorded as interrupted", async () => {
  let cancelled = false; let sent = 0;
  const chunks = chatStream({ reasoning: 0, text: pieces(10000, (i) => `第${i}句。`), finish: "stop" });
  const upstream = new ReadableStream<Uint8Array>({
    async pull(c) { await new Promise((r) => setTimeout(r, 1)); c.enqueue(enc.encode(chunks[sent++])); },
    cancel() { cancelled = true; }
  });
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); } } as unknown as ExecutionContext;
  let record: Record | undefined;
  const response = observeResponse(new Response(upstream, { headers: { "content-type": "text/event-stream" } }), "chat", ctx,
    async (out, interrupted) => { record = snapshot(out, interrupted); });
  assert.ok(response.body);
  const reader = response.body.getReader();
  for (let i = 0; i < 20; i++) await reader.read();
  await reader.cancel();
  while (pending.length) await Promise.all(pending.splice(0));
  // A pull already under way when the client left may still finish; after that nothing more is read.
  await new Promise((r) => setTimeout(r, 50));
  const settled = sent;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(cancelled, true, "upstream cancelled");
  assert.equal(sent, settled, "nothing read from upstream after the client left");
  assert.ok(sent < 200, `upstream read stopped early (${sent} of ${chunks.length})`);
  assert.ok(record);
  assert.equal(record.interrupted, true);
  assert.equal(record.complete, false);
  assert.ok(record.text.startsWith("第0句。第1句。"), "the part received was recorded");
});

test("a client that stops after a fast upstream has ended is still recorded as interrupted", async () => {
  // Upstream hands over everything at once, so the recording branch reads to the end while the client is still
  // reading; the record must wait for the client and call the reply interrupted, as the old wrapper did.
  const chunks = chatStream({ reasoning: 0, text: pieces(300, (i) => `第${i}句。`), finish: "stop" });
  let i = 0;
  const upstream = new ReadableStream<Uint8Array>({ pull(c) { if (i < chunks.length) c.enqueue(enc.encode(chunks[i++])); else c.close(); } });
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); } } as unknown as ExecutionContext;
  let record: Record | undefined;
  const response = observeResponse(new Response(upstream, { headers: { "content-type": "text/event-stream" } }), "chat", ctx,
    async (out, interrupted) => { record = snapshot(out, interrupted); });
  assert.ok(response.body);
  const reader = response.body.getReader();
  for (let k = 0; k < 10; k++) await reader.read();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(i, chunks.length, "upstream was read to the end before the client stopped");
  const recordedYet = () => record !== undefined; // a call, so TypeScript does not narrow `record` for good here
  assert.equal(recordedYet(), false, "nothing recorded while the client is still reading");
  await reader.cancel();
  while (pending.length) await Promise.all(pending.splice(0));
  assert.ok(record);
  assert.equal(record.interrupted, true);
  assert.ok(record.text.startsWith("第0句。第1句。"), "the part received was recorded");
});

test("a client that reads to the end after a fast upstream has ended is recorded as not interrupted", async () => {
  const chunks = chatStream({ reasoning: 0, text: pieces(300, (i) => `第${i}句。`), finish: "stop" });
  let i = 0;
  const upstream = new ReadableStream<Uint8Array>({ pull(c) { if (i < chunks.length) c.enqueue(enc.encode(chunks[i++])); else c.close(); } });
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); } } as unknown as ExecutionContext;
  let record: Record | undefined;
  const response = observeResponse(new Response(upstream, { headers: { "content-type": "text/event-stream" } }), "chat", ctx,
    async (out, interrupted) => { record = snapshot(out, interrupted); });
  assert.ok(response.body);
  const reader = response.body.getReader();
  for (let k = 0; k < 10; k++) await reader.read();
  await new Promise((r) => setTimeout(r, 50));
  while (!(await reader.read()).done) { /* the rest */ }
  while (pending.length) await Promise.all(pending.splice(0));
  assert.ok(record);
  assert.equal(record.interrupted, false);
  assert.equal(record.complete, true);
});

test("past 256000 characters of a JSON body the recording branch stops, and upstream follows the client's pace again", async () => {
  const piece = `"${"y".repeat(9998)}",`;
  const pieces = ['{"model":"m","parts":[', ...Array.from({ length: 100 }, () => piece), '""]}'];
  let pulled = 0;
  const upstream = new ReadableStream<Uint8Array>({ pull(c) { if (pulled < pieces.length) c.enqueue(enc.encode(pieces[pulled++])); else c.close(); } });
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); } } as unknown as ExecutionContext;
  let record: Record | undefined;
  const response = observeResponse(new Response(upstream, { headers: { "content-type": "application/json" } }), "chat", ctx,
    async (out, interrupted) => { record = snapshot(out, interrupted); });
  assert.ok(response.body);
  const reader = response.body.getReader();
  const dec = new TextDecoder();
  let body = "";
  for (let k = 0; k < 5; k++) body += dec.decode((await reader.read()).value, { stream: true });
  await new Promise((r) => setTimeout(r, 50));
  // The recording branch read ahead to the overflow (~26 pieces), then let go; the tee no longer reads ahead for it.
  assert.ok(pulled < 40, `upstream read ${pulled} of ${pieces.length} pieces while the client had 5`);
  for (;;) { const { done, value } = await reader.read(); if (done) break; body += dec.decode(value, { stream: true }); }
  while (pending.length) await Promise.all(pending.splice(0));
  assert.equal(body, pieces.join(""), "the client got every byte");
  assert.ok(record);
  assert.deepEqual({ truncated: record.truncated, overflow: record.overflow, interrupted: record.interrupted, text: record.text },
    { truncated: true, overflow: true, interrupted: false, text: "" });
});

/**
 * The record of `all` as the old collector made it when fed `network`-byte chunks: its chunk() checked only the
 * unfinished event left over after each chunk against 128000 characters, and parsed every complete event whatever its
 * length. Rebuilt here from splitSseEvents, handing complete events straight to the collector's per-event reading
 * (private, reached past the type), so the per-event limit chunk() now has plays no part in the reference.
 */
function oldChunkReading(all: Uint8Array, network: number): Record {
  const out = new OutputCollector("messages", false, true);
  const parseEvent = (event: string) => (out as unknown as { event(event: string): void }).event(event);
  const dec = new TextDecoder();
  let rest = "";
  for (let i = 0; i < all.length; i += network) {
    const parsed = splitSseEvents(rest + dec.decode(all.slice(i, i + network), { stream: true }));
    rest = parsed.rest;
    for (const event of parsed.events) parseEvent(event);
    if (rest.length > 128000) { rest = ""; out.truncated = true; out.overflow = true; }
  }
  rest += dec.decode();
  if (rest.trim()) parseEvent(rest);
  out.finish();
  return snapshot(out, false);
}

test("an event over 128000 characters always overflows in 64 KiB blocks; the old network-chunk reading did too, except within one chunk of the limit", (t) => {
  // Fed chunks of `network` bytes, the old reading overflowed once the unfinished event passed 128000 characters at a
  // chunk boundary. An event longer than 128000 + one chunk always crossed such a boundary unfinished, so outside that
  // band both readings agree; inside it (128000 < length <= 128000 + one chunk) the old outcome depended on where the
  // chunks fell, and the new reading overflows every time. Sizes are of the long text; its event is ~100 longer.
  let bandCases = 0, bandEscapes = 0;
  for (const size of [100000, 127000, 128200, 129000, 130000, 135000, 146000, 150000, 160000, 180000, 193000, 200000, 260000]) {
    for (const pad of [0, 1, 4097, 30000, 65535]) {
      for (const char of ["x", "字"]) {
        for (const lineEnd of ["\n", "\r\n"]) {
          const stream = messagesStream({ thinking: 3, text: ["前".repeat(pad % 9000), char.repeat(size), "后"] });
          const all = enc.encode(`: ${"p".repeat(pad)}\n\n${stream.join("")}`.replace(/\n/g, lineEnd));
          const longest = Math.max(...splitSseEvents(new TextDecoder().decode(all)).events.map((e) => e.length));
          const blocks = new OutputCollector("messages");
          for (let i = 0; i < all.length; i += 65536) blocks.chunk(all.slice(i, i + 65536));
          blocks.finish();
          const got = snapshot(blocks, false);
          assert.equal(got.overflow, longest > 128000, `${size} characters (event ${longest}) overflow`);
          for (const network of [1400, 16384]) {
            const old = oldChunkReading(all, network);
            const where = `${size} × ${char}, pad ${pad}, ${JSON.stringify(lineEnd)}, ${network}-byte chunks`;
            if (longest <= 128000 - 4 || longest > 128000 + network) assert.deepEqual(got, old, where);
            else { bandCases++; if (!old.overflow) bandEscapes++; }
          }
        }
      }
    }
  }
  // The band is really exercised, and the old reading really let some events in it through.
  t.diagnostic(`${bandEscapes} of ${bandCases} cases in the band escaped overflow in the old reading`);
  assert.ok(bandCases > 0 && bandEscapes > 0, `${bandEscapes} of ${bandCases} band cases escaped overflow in the old reading`);
});
