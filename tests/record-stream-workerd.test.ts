import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { OutputCollector } from "../src/gateway/record";

// observeResponse's Workers path (IdentityTransformStream, pipeTo, BYOB readAtLeast) does not exist in Node, so it
// runs here in workerd, the open-source runtime of Cloudflare Workers that wrangler installs. A Node server plays
// the model, writing one SSE event at a time at a real pace; a small Worker returns observeResponse's response and
// counts OutputCollector.chunk calls, which is where every block read from the recording copy lands. That count
// staying near (bytes / 64 KiB) while the events number in the hundreds is the evidence that JavaScript is not
// woken per event. The same Worker also shows the client receiving the stream as it is written, not at the end.

const ROOT = resolve(import.meta.dirname, "..");
let workerdPath = "";
// The npm package (a wrangler dependency) exports the path of the binary for this platform.
try { workerdPath = (createRequire(import.meta.url)("workerd") as { default: string }).default; } catch { /* not installed */ }
const available = Boolean(workerdPath && existsSync(workerdPath));

const enc = new TextEncoder();
const sse = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
/** A thinking reply as Anthropic streams it: `thinking` small thinking deltas, then `text` text deltas. */
function messagesEvents(thinking: number, text: number): string[] {
  const out = [sse("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-4-5", content: [] } }),
    sse("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "", signature: "" } })];
  for (let i = 0; i < thinking; i++) out.push(sse("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: `想一想${i}` } }));
  out.push(sse("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "s".repeat(300) } }), sse("content_block_stop", { index: 0 }),
    sse("content_block_start", { index: 1, content_block: { type: "text", text: "" } }));
  for (let i = 0; i < text; i++) out.push(sse("content_block_delta", { index: 1, delta: { type: "text_delta", text: `第${i}句。` } }));
  out.push(sse("content_block_stop", { index: 1 }), sse("message_delta", { delta: { stop_reason: "end_turn" } }), sse("message_stop", {}));
  return out;
}

const WORKER = `
import { observeResponse, OutputCollector } from ${JSON.stringify(join(ROOT, "src/gateway/record.ts"))};
let chunks = 0;
const chunk = OutputCollector.prototype.chunk;
OutputCollector.prototype.chunk = function (bytes) { chunks++; return chunk.call(this, bytes); };
let last = null;
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/record") return Response.json(last);
    last = null; chunks = 0;
    const upstream = await fetch(env.UPSTREAM + url.search);
    return observeResponse(upstream, "messages", ctx, async (out, interrupted) => {
      last = { text: out.text, model: out.model, complete: out.complete, failed: out.failed, truncated: out.truncated,
        overflow: out.overflow, interrupted, chunks };
    }, true);
  }
};`;

let dir = "";
let workerd: ChildProcess | undefined;
let server: http.Server | undefined;
let base = "";
// What the upstream server wrote for the latest stream, and whether its client left before the end.
let upstreamLog = { written: 0, total: 0, closedEarly: false };

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address() as AddressInfo;
  await new Promise((r) => probe.close(r));
  return port;
}

before(async () => {
  if (!available) return;
  const upstream = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const events = messagesEvents(Number(u.searchParams.get("thinking")), Number(u.searchParams.get("text")));
    const breakAt = Number(u.searchParams.get("breakAt") ?? -1);
    res.writeHead(200, { "content-type": "text/event-stream", "x-upstream": "kept" });
    res.flushHeaders();
    upstreamLog = { written: 0, total: events.length, closedEarly: false };
    let i = 0;
    const timer = setInterval(() => {
      if (i === breakAt) { clearInterval(timer); res.destroy(); return; }
      if (i < events.length) { res.write(events[i++]); upstreamLog.written = i; } else { clearInterval(timer); res.end(); }
    }, Number(u.searchParams.get("gap") ?? 4));
    res.on("close", () => { clearInterval(timer); if (i < events.length) upstreamLog.closedEarly = true; });
  });
  server = upstream;
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upstreamPort = (upstream.address() as AddressInfo).port;
  dir = mkdtempSync(join(tmpdir(), "aelios-workerd-"));
  await build({ stdin: { contents: WORKER, resolveDir: ROOT, loader: "js" }, bundle: true, format: "esm", platform: "neutral",
    mainFields: ["module", "main"], outfile: join(dir, "worker.js"), logLevel: "silent" });
  const port = await freePort();
  writeFileSync(join(dir, "config.capnp"), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [ (name = "main", worker = .w), (name = "net", network = (allow = ["public", "private", "local"])) ],
  sockets = [ (name = "http", address = "127.0.0.1:${port}", http = (), service = "main") ]
);
const w :Workerd.Worker = (
  modules = [ (name = "worker", esModule = embed "worker.js") ],
  compatibilityDate = "2026-04-01",
  bindings = [ (name = "UPSTREAM", text = "http://127.0.0.1:${upstreamPort}/sse") ],
  globalOutbound = "net",
);`);
  workerd = spawn(workerdPath, ["serve", join(dir, "config.capnp")], { stdio: ["ignore", "ignore", "inherit"] });
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { await fetch(`${base}/record`); return; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error("workerd did not start");
});

after(() => {
  workerd?.kill();
  server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function record(): Promise<Record<string, unknown>> {
  for (let i = 0; i < 50; i++) {
    const value = await (await fetch(`${base}/record`)).json() as Record<string, unknown> | null;
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("no record");
}

test("workerd: the client gets the reply as it streams, unchanged, and the record wakes JavaScript per 64 KiB, not per event",
  { skip: !available && "workerd is not installed" }, async (t) => {
    const events = messagesEvents(900, 100);
    const started = Date.now();
    const response = await fetch(`${base}/?thinking=900&text=100&gap=4`);
    assert.equal(response.headers.get("x-upstream"), "kept");
    assert.ok(response.body);
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let firstAt = -1;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (firstAt < 0) firstAt = Date.now() - started;
      parts.push(value);
    }
    const total = Date.now() - started;
    const bytes = Buffer.concat(parts);
    assert.equal(bytes.toString(), events.join(""), "byte for byte what upstream sent");
    // Streaming: the first bytes arrive long before the end, and in many pieces, not one block at the end.
    assert.ok(firstAt < total / 4, `first bytes after ${firstAt} ms of ${total} ms`);
    assert.ok(parts.length > events.length / 4, `${parts.length} reads for ${events.length} events`);
    const got = await record();
    const reference = new OutputCollector("messages", true, true);
    reference.chunk(enc.encode(events.join("")));
    reference.finish();
    assert.deepEqual({ text: got.text, model: got.model, complete: got.complete, failed: got.failed, truncated: got.truncated, overflow: got.overflow },
      { text: reference.text, model: reference.model, complete: reference.complete, failed: reference.failed, truncated: reference.truncated, overflow: reference.overflow });
    assert.equal(got.interrupted, false);
    const blocks = Math.ceil(bytes.length / 65536);
    t.diagnostic(`${events.length} events, ${bytes.length} bytes, ${parts.length} client reads, first bytes at ${firstAt} of ${total} ms, ${got.chunks} reads of the copy`);
    assert.ok(Number(got.chunks) <= blocks + 2, `${got.chunks} reads of the copy for ${events.length} events (${bytes.length} bytes)`);
  });

test("workerd: a client that leaves stops the upstream read and the part received is recorded as interrupted",
  { skip: !available && "workerd is not installed" }, async () => {
    const controller = new AbortController();
    const response = await fetch(`${base}/?thinking=0&text=2000&gap=4`, { signal: controller.signal });
    assert.ok(response.body);
    const reader = response.body.getReader();
    let reads = 0;
    try { while (reads < 60) { const { done } = await reader.read(); if (done) break; reads++; } } catch { /* aborted */ }
    controller.abort();
    const got = await record();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(upstreamLog.closedEarly, true, "the Worker closed its upstream request");
    assert.ok(upstreamLog.written < upstreamLog.total / 4, `upstream wrote ${upstreamLog.written} of ${upstreamLog.total} events`);
    assert.equal(got.interrupted, true);
    assert.equal(got.complete, false);
    assert.match(String(got.text), /^第0句。第1句。/);
  });

test("workerd: an upstream that breaks mid-stream errors the client's stream and the part received is recorded as interrupted",
  { skip: !available && "workerd is not installed" }, async () => {
    const response = await fetch(`${base}/?thinking=0&text=200&gap=2&breakAt=80`);
    let failed = false;
    try { await response.arrayBuffer(); } catch { failed = true; }
    assert.equal(failed, true, "the client sees the stream fail");
    const got = await record();
    assert.equal(got.interrupted, true);
    assert.equal(got.complete, false);
    assert.match(String(got.text), /^第0句。第1句。/);
  });
