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
// npm ci installs it on every platform workerd supports (it is a dependency of wrangler, the binary an optional
// per-platform package), so in CI a missing binary is an install problem and fails these tests instead of skipping.
const required = Boolean(process.env.CI);
const skip = !available && !required && "workerd is not installed (the Workers path of observeResponse is NOT tested)";
if (!available) {
  console.error(`\n*** tests/record-stream-workerd.test.ts: workerd binary not found; ${required ? "failing (CI)" : "SKIPPING the workerd tests"} ***\n`);
}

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

const jsonReply = (bytes: number) =>
  JSON.stringify({ model: "claude-opus-4-5", content: [{ type: "text", text: "y".repeat(bytes) }], stop_reason: "end_turn" });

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
    if (url.pathname === "/progress") return Response.json({ chunks, recorded: last !== null });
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
  if (!available) {
    if (required) throw new Error("workerd binary not found under CI: npm ci should have installed it with wrangler");
    return;
  }
  const upstream = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const jsonBytes = Number(u.searchParams.get("json") ?? 0);
    if (jsonBytes) { // one JSON reply of about that many bytes, written at once
      res.writeHead(200, { "content-type": "application/json" });
      upstreamLog = { written: 0, total: 1, closedEarly: false };
      res.on("close", () => { if (!res.writableFinished) upstreamLog.closedEarly = true; });
      res.end(jsonReply(jsonBytes), () => { upstreamLog.written = 1; });
      return;
    }
    const events = messagesEvents(Number(u.searchParams.get("thinking")), Number(u.searchParams.get("text")));
    const breakAt = Number(u.searchParams.get("breakAt") ?? -1);
    res.writeHead(200, { "content-type": "text/event-stream", "x-upstream": "kept" });
    res.flushHeaders();
    upstreamLog = { written: 0, total: events.length, closedEarly: false };
    if (u.searchParams.get("burst")) { // everything at once, as fast as the Worker reads it
      res.on("close", () => { if (!res.writableFinished) upstreamLog.closedEarly = true; });
      res.end(events.join(""), () => { upstreamLog.written = events.length; });
      return;
    }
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
  { skip }, async (t) => {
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
  { skip }, async () => {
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
  { skip }, async () => {
    const response = await fetch(`${base}/?thinking=0&text=200&gap=2&breakAt=80`);
    let failed = false;
    try { await response.arrayBuffer(); } catch { failed = true; }
    assert.equal(failed, true, "the client sees the stream fail");
    const got = await record();
    assert.equal(got.interrupted, true);
    assert.equal(got.complete, false);
    // A part of what upstream wrote before it broke: how much of it reached the recording branch before the error
    // is a matter of timing, so only that it is a non-empty start of the text sent.
    const reference = new OutputCollector("messages", true, true);
    reference.chunk(enc.encode(messagesEvents(0, 200).slice(0, 80).join("")));
    reference.finish();
    assert.ok(String(got.text).length > 0 && reference.text.startsWith(String(got.text)), `recorded ${JSON.stringify(got.text).slice(0, 60)}`);
  });

test("workerd: a client that stops after a fast upstream has ended is recorded as interrupted, not complete",
  { skip }, async (t) => {
    // Upstream writes ~38 MB at once; the recording branch reads all of it while the client has read a little and
    // paused (node:http, so the pause reaches the socket; fetch would buffer the body). That is many times what the
    // sockets in between hold (a few MB even with autotuning), so the client's branch is still handing over. The
    // record must wait for the client.
    const events = messagesEvents(350000, 50);
    const bytes = enc.encode(events.join("")).length;
    const request = http.get(`${base}/?thinking=350000&text=50&burst=1`);
    t.after(() => request.destroy()); // also when an assertion fails, so the paused socket does not hold the run open
    const response = await new Promise<http.IncomingMessage>((r) => request.on("response", r));
    let received = 0;
    await new Promise<void>((r) => response.on("data", (piece: Buffer) => { received += piece.length; if (received > 100_000) { response.pause(); r(); } }));
    let progress = { chunks: 0, recorded: false };
    for (let k = 0; k < 150 && progress.chunks < Math.floor(bytes / 65536); k++) {
      await new Promise((r) => setTimeout(r, 100));
      progress = await (await fetch(`${base}/progress`)).json() as typeof progress;
    }
    assert.ok(progress.chunks >= Math.floor(bytes / 65536), `the recording branch read the whole ${bytes} bytes (${progress.chunks} blocks)`);
    assert.equal(progress.recorded, false, `no record while the client is still reading (it has ${received} bytes)`);
    request.destroy();
    const got = await record();
    assert.equal(got.interrupted, true);
    assert.equal(got.complete, true, "the collector saw the whole reply; only the client stopped");
  });

test("workerd: a slow client gets all of a 5 MB reply that upstream sent at once, and it is recorded",
  { skip }, async (t) => {
    // node:http with a pause after every piece, so the slowness reaches workerd through the socket (fetch would
    // buffer the body as fast as it comes) and the tee has to hold what the client has not taken yet.
    const events = messagesEvents(40000, 100);
    const expected = events.join("");
    const request = http.get(`${base}/?thinking=40000&text=100&burst=1`);
    t.after(() => request.destroy());
    const response = await new Promise<http.IncomingMessage>((r) => request.on("response", r));
    const parts: Buffer[] = [];
    let upstreamDoneAt = -1;
    await new Promise<void>((resolve, reject) => {
      response.on("data", (piece: Buffer) => {
        parts.push(piece);
        if (upstreamDoneAt < 0 && upstreamLog.written === events.length) upstreamDoneAt = parts.length;
        response.pause();
        setTimeout(() => response.resume(), 30);
      });
      response.on("end", resolve);
      response.on("error", reject);
    });
    const bytes = Buffer.concat(parts);
    assert.ok(bytes.length > 5_000_000, `${bytes.length} bytes`);
    assert.equal(bytes.toString(), expected, "byte for byte what upstream sent");
    assert.ok(upstreamDoneAt > 0 && upstreamDoneAt < parts.length / 2,
      `upstream had sent everything after ${upstreamDoneAt} of ${parts.length} client pieces: the rest waited in the tee`);
    const got = await record();
    const reference = new OutputCollector("messages", true, true);
    reference.chunk(enc.encode(expected));
    reference.finish();
    assert.equal(got.interrupted, false);
    assert.deepEqual({ text: got.text, model: got.model, complete: got.complete, failed: got.failed, truncated: got.truncated, overflow: got.overflow },
      { text: reference.text, model: reference.model, complete: reference.complete, failed: reference.failed, truncated: reference.truncated, overflow: reference.overflow });
    t.diagnostic(`${bytes.length} bytes in ${parts.length} paused client pieces; upstream finished after piece ${upstreamDoneAt}`);
  });

test("workerd: past 256000 characters of a JSON reply the recording branch lets go, so a slow client sets upstream's pace again",
  { skip }, async (t) => {
    // 40 MB of JSON, more than the record keeps (it is recorded as truncated / overflow) and far more than the sockets
    // hold. With the recording branch still reading, the tee would take all of it from upstream at once and hold it
    // for the paused client; with it cancelled, upstream can only write as fast as the client reads.
    const size = 40_000_000;
    const expected = jsonReply(size);
    const request = http.get(`${base}/?json=${size}`);
    t.after(() => request.destroy());
    const response = await new Promise<http.IncomingMessage>((r) => request.on("response", r));
    const parts: Buffer[] = [];
    let received = 0;
    await new Promise<void>((r) => {
      const first = (piece: Buffer) => {
        parts.push(piece); received += piece.length;
        if (received > 1_000_000) { response.pause(); response.off("data", first); r(); }
      };
      response.on("data", first);
    });
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(upstreamLog.written, 0, "upstream has not been able to hand over the whole reply while the client is paused");
    await new Promise<void>((resolve, reject) => {
      response.on("data", (piece: Buffer) => parts.push(piece));
      response.on("end", resolve);
      response.on("error", reject);
      response.resume();
    });
    const bytes = Buffer.concat(parts);
    assert.equal(bytes.length, Buffer.byteLength(expected));
    assert.ok(bytes.toString() === expected, "byte for byte what upstream sent");
    const got = await record();
    assert.deepEqual({ truncated: got.truncated, overflow: got.overflow, interrupted: got.interrupted, text: got.text },
      { truncated: true, overflow: true, interrupted: false, text: "" });
  });

