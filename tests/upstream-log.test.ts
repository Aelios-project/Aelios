import { strict as assert } from "node:assert";
import { test } from "node:test";
import { headerIdForLog, identifierForLog, logFailedResponse, logUpstreamFailure, READ_LIMIT, readUpstreamError, scrubForLog } from "../src/utils/upstreamLog";
import { callOpenAICompat } from "../src/proxy/openaiAdapter";

async function captured(work: () => Promise<unknown> | unknown): Promise<Record<string, unknown>[]> {
  const original = console.warn;
  const lines: Record<string, unknown>[] = [];
  console.warn = (...args: unknown[]) => { if (args[0] === "upstream call failed") lines.push(args[1] as Record<string, unknown>); };
  try { await work(); } finally { console.warn = original; }
  return lines;
}
const base = { provider: "openai", model: "openai/gpt-4o" };

test("credential formats and ids are removed whole, before anything is cut", () => {
  const cases: [string, string][] = [
    ["key sk-proj-AbC_dEf-123_ghijklmnopqrstuvwxyz end", "sk-proj"],
    ["key AIzaSyA1b2C3d4E5f6G7h8I9j0KlMnOpQrStUvW end", "AIza"],
    ["token cfut_AbCdEfGhIjKlMnOpQrStUvWx12 end", "cfut_"],
    ["token cfat_AbCdEfGhIjKlMnOpQrStUvWx12 end", "cfat_"],
    ["bare 0a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T end", "0a1B2c3D"],
    ["refresh rt_AbCdEfGhIjKlMnOp.QrStUvWx-123 end", "rt_AbC"],
    ["Cookie: __cf_bm=abc123; session=xyz789", "abc123"],
    ["set __Secure-next-auth.session-token=s3cr3tvalue; Path=/", "s3cr3tvalue"],
    ["got token=abc12345 and api_key=zzz99999", "abc12345"],
    ["got token=abc12345 and api_key=zzz99999", "zzz99999"],
    ["account 0123456789abcdef0123456789abcdef missing", "0123456789abcdef"],
    ["GET /accounts/acct-name-1/ai/run 404", "acct-name-1"],
    ["user 123e4567-e89b-12d3-a456-426614174000 not found", "123e4567"],
    ["mail owner@example.com please", "owner@example.com"],
    ["Rate limit reached for gpt-4o in organization org-AbCdEfGhIjKlMnOpQrStUvWx on tokens per min", "org-AbC"],
    ["Rate limit reached in project proj_AbCdEfGhIjKlMnOpQrStUvWx on requests per min", "proj_AbC"],
    ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U end", "eyJ"]
  ];
  for (const [text, secret] of cases) assert.ok(!scrubForLog(text).includes(secret), `${secret} left in: ${scrubForLog(text)}`);
  assert.equal(scrubForLog("subscription_sharing_usage_limit_exceeded"), "subscription_sharing_usage_limit_exceeded");
});

test("code, type and param are logged only as short identifiers", () => {
  assert.equal(identifierForLog("subscription_sharing_user_not_eligible"), "subscription_sharing_user_not_eligible");
  assert.equal(identifierForLog("input[0].content"), "input[0].content");
  assert.equal(identifierForLog(400), "400");
  assert.equal(identifierForLog("please remember this"), "[unrecognized]");
  assert.equal(identifierForLog("sk-proj-abc_def_ghijklmnopqrstuvwxyz"), "[unrecognized]");
  assert.equal(identifierForLog("x".repeat(81)), "[unrecognized]");
  // Real codes and dated model names are not mistaken for ids.
  for (const name of ["chatpass_v2_scope_not_authorized", "chatpass_v2_invalid_authorization_context",
    "claude-3-7-sonnet-20250219-thinking-high", "gemini-2.5-flash-preview-09-2025", "@cf/meta/llama-3.1-8b-instruct-fp8-fast"]) {
    assert.equal(identifierForLog(name), name);
  }
  assert.equal(identifierForLog("0123456789abcdef0123456789abcdef"), "[unrecognized]");
  assert.equal(identifierForLog("org-AbCdEfGhIjKlMnOpQrStUvWx"), "[unrecognized]");
});

test("header request ids are kept as the provider's own, but not when they carry a credential or an email", () => {
  assert.equal(headerIdForLog("req_0123456789abcdef0123456789abcdef"), "req_0123456789abcdef0123456789abcdef");
  assert.equal(headerIdForLog("8f00aa1234567890-SIN"), "8f00aa1234567890-SIN");
  assert.equal(headerIdForLog("sk-proj-AbC_dEf-123_ghijklmnopqrstuvwxyz"), "[unrecognized]");
  assert.equal(headerIdForLog("owner@example.com"), "[unrecognized]");
});

test("a JSON error longer than the read limit still gives its code, and its true size", async () => {
  const long = JSON.stringify({ error: { code: "context_length_exceeded", type: "invalid_request_error", param: "messages",
    message: `This model's maximum context length is 8192 tokens. ${"z".repeat(6000)}` } });
  const fields = await readUpstreamError(new Response(long).body, long.length);
  assert.equal(fields.code, "context_length_exceeded");
  assert.equal(fields.type, "invalid_request_error");
  assert.equal(fields.param, "messages");
  assert.equal(fields.body_bytes, long.length);
});

test("a Workers AI failure logs its numeric code even behind a prefix, never its text", async () => {
  const lines = await captured(() => callOpenAICompat({ AI: { async run() { throw new Error("AiError: 3036: daily allocation used for my-private-words"); } } } as any,
    { model: "workers-ai/@cf/meta/llama-3.1-8b-instruct", messages: [{ role: "user", content: "hi" }] } as any));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].code, "3036");
  assert.ok(!JSON.stringify(lines).includes("my-private-words"));
});

test("error fields are read from each provider's shape", async () => {
  const body = (value: unknown) => new Response(JSON.stringify(value)).body;
  assert.deepEqual(await readUpstreamError(body({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })),
    { code: null, type: "overloaded_error", param: null, message: "Overloaded" });
  assert.deepEqual(await readUpstreamError(body([{ error: { code: 400, status: "INVALID_ARGUMENT", message: "bad" } }])),
    { code: "400", type: "INVALID_ARGUMENT", param: null, message: "bad" });
  assert.deepEqual(await readUpstreamError(body({ success: false, errors: [{ code: 10000, message: "Authentication error" }] })),
    { code: "10000", type: null, param: null, message: "Authentication error" });
  assert.equal((await readUpstreamError(new Response("<html>Attention Required</html>").body)).message, "<html>Attention Required</html>");
});

test("a failed answer is read only up to the limit, and a stalled body does not hold the log", async () => {
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({ pull(controller) { pulled += 1024; controller.enqueue(new Uint8Array(1024).fill(97)); } });
  const head = await readUpstreamError(endless);
  assert.equal(String(head.message).length, READ_LIMIT);
  assert.ok(pulled <= READ_LIMIT * 4, `read ${pulled} bytes`);
  const stalled = new ReadableStream<Uint8Array>({ pull() { return new Promise(() => undefined); } });
  const started = Date.now();
  assert.equal((await readUpstreamError(stalled)).message, "");
  assert.ok(Date.now() - started < 3000);
});

test("logging never breaks the response: a used body, a clone that throws, a console that throws", async () => {
  const used = new Response(JSON.stringify({ error: { code: "x" } }), { status: 500 });
  await used.text();
  let lines = await captured(() => logFailedResponse(used, base));
  assert.deepEqual(lines, [{ provider: "openai", model: "openai/gpt-4o", stage: "response", status: 500 }]);

  const broken = new Response("{}", { status: 502 });
  broken.clone = () => { throw new TypeError("Body is locked"); };
  lines = await captured(() => logFailedResponse(broken, base));
  assert.equal(lines.length, 1);
  assert.equal(await broken.text(), "{}", "the caller's body is still whole");

  const original = console.warn;
  console.warn = () => { throw new Error("console gone"); };
  try {
    await logFailedResponse(new Response("{}", { status: 503 }), base);
    logUpstreamFailure({ ...base, stage: "network", code: "TypeError" });
  } finally { console.warn = original; }
});

test("with waitUntil the answer is not held: the copy is read alongside it, not in front of it", async () => {
  const pending: Promise<unknown>[] = [];
  const response = new Response(JSON.stringify({ error: { code: "insufficient_quota", message: "You exceeded your current quota." } }), { status: 429 });
  const lines = await captured(async () => {
    await logFailedResponse(response, base, promise => pending.push(promise));
    assert.equal(pending.length, 1);
    assert.equal(await response.text(), JSON.stringify({ error: { code: "insufficient_quota", message: "You exceeded your current quota." } }));
    await Promise.all(pending);
  });
  assert.equal(lines[0].code, "insufficient_quota");
  assert.equal(lines[0].message, undefined);
  assert.equal(lines[0].message_hint, "quota");
});
