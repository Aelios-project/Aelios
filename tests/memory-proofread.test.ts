import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { timingSafeEqual } from "node:crypto";
import { runInNewContext } from "node:vm";
import worker from "../src/index";
import { ADMIN_APP_SCRIPT } from "../src/api/admin/ui";
import { autoRewriteBlock } from "../src/memory/rewriteGuard";
import { sqliteFixture } from "./support/sqlite";

// PATCH /v1/memory/:id with proofread: true corrects the words and leaves where the memory came from as it is.
(crypto.subtle as any).timingSafeEqual = (a: Uint8Array, b: Uint8Array) => timingSafeEqual(a, b);

const AT = "2026-12-01T00:00:00.000Z";
const SOURCES = JSON.stringify(["msg_a", "msg_gone"]);
const DERIVED = JSON.stringify({ creation_mode: "dream_derived", recording_actor: "dream", inputs: ["message:msg_a", "message:msg_gone"] });

function setup(t: TestContext) {
  const { sqlite, db } = sqliteFixture(t);
  const vectors: any[] = [];
  const env: any = { DB: db, CHATBOX_API_KEY: "owner-key", MEMORY_MCP_API_KEY: "mcp-key",
    AI: { async run() { return { data: [[0.1, 0.2, 0.3]] }; } },
    VECTORIZE: { async upsert(rows: any[]) { vectors.push(...rows); return {}; }, async deleteByIds() { return {}; }, async query() { return { matches: [] }; } } };
  const add = (id: string, shape: Record<string, any> = {}) => sqlite.prepare(`INSERT INTO memories (id, namespace, type, content, status, tags,
      source, source_message_ids, provenance, authored_by, fact_key, vector_id, created_at, updated_at, version_status)
    VALUES (?, ?, ?, '喜欢蓝色。。', 'active', '[]', ?, ?, ?, ?, ?, ?, ?, ?, 'current')`)
    .run(id, shape.namespace ?? "default", shape.type ?? "fact", shape.source ?? "dream", shape.sources ?? SOURCES,
      shape.provenance === undefined ? DERIVED : shape.provenance, shape.authored_by ?? null, shape.fact_key ?? null, `mem_${id}`, AT, AT);
  const message = (id: string) => sqlite.prepare(`INSERT INTO messages (id, conversation_id, namespace, role, content, source, created_at)
    VALUES (?, 'default:default', 'default', 'user', '我喜欢蓝色', 'test', ?)`).run(id, AT);
  const row = (id: string) => sqlite.prepare("SELECT * FROM memories WHERE id = ?").get(id) as any;
  const revisions = (id: string) => sqlite.prepare("SELECT * FROM memory_revisions WHERE memory_id = ? ORDER BY created_at").all(id) as any[];
  const call = async (method: string, path: string, body?: unknown, key = "owner-key", headers = {}) => {
    const response = await worker.fetch(new Request(`https://aelios.test${path}`, { method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env, { waitUntil() {} } as any);
    return { status: response.status, body: await response.json() as any };
  };
  message("msg_a");
  return { sqlite, vectors, add, message, row, revisions, call };
}

test("proofreading changes the words and keeps the sources and provenance, even of messages that are gone", async (t) => {
  const { vectors, add, row, revisions, call } = setup(t);
  add("m1");
  const { status, body } = await call("PATCH", "/v1/memory/m1", { content: "喜欢蓝色。", proofread: true });
  assert.equal(status, 200);
  assert.deepEqual([body.data.id, body.data.content, body.data.source_message_ids], ["m1", "喜欢蓝色。", ["msg_a", "msg_gone"]]);
  const after = row("m1");
  assert.deepEqual([after.content, after.source_message_ids, after.provenance], ["喜欢蓝色。", SOURCES, DERIVED]);
  assert.notEqual(after.updated_at, AT);
  assert.deepEqual(revisions("m1").map((r) => [r.content, r.source_message_ids, r.provenance, r.reason]), [["喜欢蓝色。。", SOURCES, DERIVED, "proofread"]]);
  assert.deepEqual(vectors.map((v) => [v.id, v.metadata.content]), [["mem_m1", "喜欢蓝色。"]]);
});

test("without the flag an edit clears them, as before", async (t) => {
  const { add, row, revisions, call } = setup(t);
  for (const [id, more] of [["m1", {}], ["m2", { proofread: false }]] as const) {
    add(id);
    assert.equal((await call("PATCH", `/v1/memory/${id}`, { content: "喜欢蓝色。", ...more })).status, 200);
    assert.equal(row(id).source_message_ids, "[]");
    assert.equal(JSON.parse(row(id).provenance).creation_mode, "unknown");
    assert.equal(revisions(id)[0].reason, "edit");
  }
  add("m3");
  await call("PATCH", "/v1/memory/m3", { content: "喜欢蓝色。", source_message_ids: ["msg_a", "msg_gone"] });
  assert.equal(row("m3").source_message_ids, '["msg_a"]');
});

test("it cannot carry sources of its own, and must be a boolean", async (t) => {
  const { add, row, revisions, call } = setup(t);
  add("m1");
  for (const body of [{ proofread: true, source_message_ids: ["msg_a"] }, { proofread: true, source_message_ids: [] }, { proofread: true, source_message_ids: null }, { proofread: "true" }]) {
    assert.equal((await call("PATCH", "/v1/memory/m1", { content: "喜欢蓝色。", ...body })).status, 400, JSON.stringify(body));
  }
  assert.deepEqual([row("m1").content, revisions("m1").length], ["喜欢蓝色。。", 0]);
});

test("a source withdrawn before stays withdrawn, and one withdrawn after still takes the memory with it", async (t) => {
  const { add, message, row, call } = setup(t);
  message("msg_b");
  add("m1", { sources: '["msg_a"]', provenance: JSON.stringify({ creation_mode: "dream_derived", inputs: ["message:msg_a"] }) });
  add("m2", { sources: '["msg_b"]', provenance: JSON.stringify({ creation_mode: "dream_derived", inputs: ["message:msg_b"] }) });
  await call("DELETE", "/v1/raw/msg_b?mode=withdraw&namespace=default");
  const withdrawn = row("m2");
  assert.notEqual(withdrawn?.status, "active");
  await call("PATCH", "/v1/memory/m1", { content: "喜欢蓝色。", proofread: true });
  assert.equal(row("m1").source_message_ids, '["msg_a"]');
  const { body } = await call("DELETE", "/v1/raw/msg_a?mode=withdraw&namespace=default");
  assert.deepEqual(body.data.withdrawn_memories, ["m1"]);
});

test("whether the automatic passes may rewrite a memory is the same after proofreading", async (t) => {
  const { add, row, call } = setup(t);
  const shapes = { ordinary: {}, mcp: { source: "mcp" }, signed: { authored_by: "小雨" }, world: { type: "world_fact" }, none: { provenance: null },
    explicit: { provenance: JSON.stringify({ creation_mode: "agent_explicit" }) } };
  for (const [id, shape] of Object.entries(shapes)) {
    add(id, shape);
    const before = [autoRewriteBlock(row(id), "update"), autoRewriteBlock(row(id), "archive")];
    assert.equal((await call("PATCH", `/v1/memory/${id}`, { content: "喜欢蓝色。", proofread: true })).status, 200);
    assert.deepEqual([autoRewriteBlock(row(id), "update"), autoRewriteBlock(row(id), "archive")], before, id);
  }
  assert.equal(autoRewriteBlock(row("ordinary"), "update"), null);
  assert.equal(autoRewriteBlock(row("explicit"), "update"), "target_explicit");
});

test("decision records and other spaces are refused as before", async (t) => {
  const { add, row, call } = setup(t);
  add("d1", { type: "decision", fact_key: "decision:synthetic-plan" });
  add("w1", { namespace: "wangshu" });
  const edit = { content: "喜欢蓝色。", proofread: true };
  const decided = await call("PATCH", "/v1/memory/d1", edit);
  assert.deepEqual([decided.status, decided.body.error.type], [409, "scoped_decision_immutable"]);
  assert.equal((await call("PATCH", "/v1/memory/w1", { ...edit, namespace: "wangshu" }, "mcp-key")).status, 404);
  const named = await call("PATCH", "/v1/memory/w1", { ...edit, namespace: "wangshu" }, "mcp-key", { "x-aelios-require-namespace": "1" });
  assert.deepEqual([named.status, named.body.error.type], [409, "namespace_mismatch"]);
  assert.deepEqual([row("d1").content, row("w1").content], ["喜欢蓝色。。", "喜欢蓝色。。"]);
});

test("expected_updated_at: a memory changed since it was read is not written over", async (t) => {
  const { add, row, revisions, call } = setup(t);
  add("m1");
  const listed = (await call("GET", "/v1/memory?namespace=default")).body;
  assert.equal(listed.supports_proofread, true);
  const seen = listed.data[0].updated_at;
  const first = await call("PATCH", "/v1/memory/m1", { content: "喜欢深蓝色。", expected_updated_at: seen });
  assert.equal(first.status, 200);
  const late = await call("PATCH", "/v1/memory/m1", { content: "喜欢蓝色。", proofread: true, expected_updated_at: seen });
  assert.deepEqual([late.status, late.body.error.type], [409, "memory_changed"]);
  assert.deepEqual([row("m1").content, revisions("m1").length], ["喜欢深蓝色。", 1]);
  assert.equal((await call("PATCH", "/v1/memory/m1", { content: "喜欢蓝色。", expected_updated_at: first.body.data.updated_at })).status, 200);
});

test("two saves at the same moment: one is written, the other is told, and leaves no version behind", async (t) => {
  const { sqlite, add, row, revisions, call } = setup(t);
  add("m1");
  // Another window's save lands after this one was checked, just before it is written.
  sqlite.exec(`CREATE TRIGGER other_window AFTER INSERT ON memory_revisions BEGIN
    UPDATE memories SET content = '别处改的', updated_at = '2026-12-02T00:00:00.000Z' WHERE id = 'm1'; END`);
  const late = await call("PATCH", "/v1/memory/m1", { content: "喜欢蓝色。", proofread: true, expected_updated_at: AT });
  assert.deepEqual([late.status, late.body.error.type], [409, "memory_changed"]);
  assert.deepEqual([row("m1").content, revisions("m1").length], ["别处改的", 0]);
  // Gone in that moment is not the same as changed.
  sqlite.exec(`DROP TRIGGER other_window; CREATE TRIGGER other_window AFTER INSERT ON memory_revisions BEGIN DELETE FROM memories WHERE id = 'm1'; END`);
  assert.equal((await call("PATCH", "/v1/memory/m1", { content: "喜欢蓝色。", expected_updated_at: row("m1").updated_at })).status, 404);
  add("m2");
  const both = await Promise.all(["甲", "乙"].map((content) => call("PATCH", "/v1/memory/m2", { content, expected_updated_at: AT })));
  assert.deepEqual(both.map((one) => one.status).sort(), [200, 409]);
  assert.deepEqual([row("m2").content, revisions("m2").length], [["甲", "乙"][both.findIndex((one) => one.status === 200)], 1]);
});

test("expected_updated_at must be a string", async (t) => {
  const { add, row, call } = setup(t);
  add("m1");
  for (const value of [null, 1, {}]) assert.equal((await call("PATCH", "/v1/memory/m1", { content: "喜欢蓝色。", expected_updated_at: value })).status, 400);
  assert.equal(row("m1").content, "喜欢蓝色。。");
});

test("the admin page sends proofread only when it is ticked, and says when the memory has changed", async () => {
  const app = runInNewContext(`${ADMIN_APP_SCRIPT}\nmemoryAdmin()`, {
    localStorage: { getItem: () => null, setItem() {} }, location: { origin: "https://aelios.test" }, URLSearchParams,
    document: { documentElement: { dataset: {} } }, window: { setTimeout() {} },
    fetch: async (_url: string, options: any) => { sent.push(JSON.parse(options.body)); return new Response(JSON.stringify(reply.body), { status: reply.status }); }
  });
  const sent: any[] = [];
  let loads = 0;
  let reply = { status: 200, body: {} as any };
  app.icons = () => {}; app.loadMemories = async () => { loads += 1; }; app.apiKey = "owner";
  const memory: any = { id: "m1", type: "fact", content: "喜欢蓝色。。", updated_at: AT, source_message_ids: ["msg_a"] };
  app.toggleMemoryEdit(memory);
  assert.equal(memory.draft.proofread, false);
  await app.saveMemory(memory);
  memory.draft.proofread = true;
  reply = { status: 409, body: { error: { message: "changed", type: "memory_changed" } } };
  await app.saveMemory(memory);
  assert.deepEqual(sent.map((body) => [body.proofread, body.expected_updated_at, "source_message_ids" in body]), [[undefined, AT, false], [true, AT, false]]);
  assert.equal(app.toast, "此记忆已在别处更新，请复制修改内容后重新打开");
  assert.deepEqual([memory.editing, loads], [true, 1], "what was typed is still there to copy");
  app.toggleMemoryEdit(memory);
  assert.equal(loads, 2, "closed, the list is read again");
});
