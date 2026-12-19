import { strict as assert } from "node:assert";
import { test } from "node:test";
import { carriesNothingRecorded, observeResponse, OutputCollector } from "../src/gateway/record";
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

async function runBoth(make: () => ReadableStream<Uint8Array>, protocol: Protocol, sse: boolean, filterCode: boolean) {
  const results: { body: string; error: boolean; record: Record }[] = [];
  for (const observe of [legacyObserve, observeResponse]) {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); } } as unknown as ExecutionContext;
    let record: Record | undefined;
    const upstream = new Response(make(), { headers: { "content-type": sse ? "text/event-stream" : "application/json", "x-upstream": "kept" } });
    const response = observe(upstream, protocol, ctx, async (out, interrupted) => { record = snapshot(out, interrupted); }, filterCode);
    assert.equal(response.headers.get("x-upstream"), "kept");
    let body = ""; let error = false;
    try { body = await response.text(); } catch { error = true; }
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

const fixtures: Array<{ name: string; protocol: Protocol; chunks: string[]; sse?: boolean; failAfter?: number; split?: number }> = [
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
  { name: "JSON upstream reset", protocol: "chat", sse: false, chunks: ["{\"model\":\"m\",\"choi", "ces\":[]}"], failAfter: 1 }
];

for (const fixture of fixtures) {
  for (const filterCode of [false, true]) {
    test(`record after stream matches the per-chunk reading: ${fixture.name}${filterCode ? " (code filter)" : ""}`, async () => {
      const { legacy, current } = await runBoth(() => source(fixture.chunks, fixture), fixture.protocol, fixture.sse !== false, filterCode);
      assert.equal(current.error, legacy.error);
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

test("an event too long to hold overflows the same way in 64 KiB blocks as in network-sized chunks", () => {
  for (const size of [100000, 140000, 300000]) {
    const all = enc.encode(messagesStream({ thinking: 3, text: ["前", "x".repeat(size), "后"] }).join(""));
    for (const network of [1400, 16384]) {
      const reference = new OutputCollector("messages", false, true);
      for (let i = 0; i < all.length; i += network) reference.chunk(all.slice(i, i + network));
      reference.finish();
      const blocks = new OutputCollector("messages");
      for (let i = 0; i < all.length; i += 65536) blocks.chunk(all.slice(i, i + 65536));
      blocks.finish();
      assert.deepEqual(snapshot(blocks, false), snapshot(reference, false), `${size} characters, ${network}-byte chunks`);
    }
  }
});
