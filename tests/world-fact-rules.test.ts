import { strict as assert } from "node:assert";
import { test, beforeEach, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { timingSafeEqual } from "node:crypto";
import worker from "../src/index";
import { ADMIN_APP_SCRIPT } from "../src/api/admin/ui";
import { runInNewContext } from "node:vm";
import { invalidateSettingsCache } from "../src/gateway/config";
import { parseJudgeNote, runCandidateJudge } from "../src/memory/candidateJudge";
import { CLEF_MODEL } from "../src/memory/clefJudge";
import { applyDreamV2 } from "../src/memory/dream/lifecyclePhase";
import { UNCLASSIFIED_DREAM_SOURCE } from "../src/memory/provenance";
import { autoRewriteBlock } from "../src/memory/rewriteGuard";
import { writableTarget } from "../src/memory/rolling/episodes";
import { rollingExplicitWrites } from "../src/memory/rolling/payload";
import { selectDreamMemoryContext } from "../src/memory/dream/helpers";
import { importMemoryEntries } from "../src/memory/transfer/importEntries";
import { writeMemory } from "../src/memory/writePolicy";
import { findSimilarActiveMemory } from "../src/memory/dedupGate";
import { listStaleWorldFacts } from "../src/db/retention";
import { sqliteFixture } from "./support/sqlite";

// World knowledge (type world_fact) mostly arrives through MCP remember: the Resident's web-search learning writes
// it with source mcp. The rules follow the category, not the channel: a world fact is not a hand-written memory just
// because remember stored it, so automatic tidying may propose changes to it. Every other type keeps exactly the
// protection it had. World facts are also counted and listed apart from the other memories. Synthetic data only.
(crypto.subtle as any).timingSafeEqual = (a: Uint8Array, b: Uint8Array) => timingSafeEqual(a, b);
let sqlite: DatabaseSync;
let env: any;
let clefCalls: number;
let clefAnswers: () => Record<string, unknown>;
// What the vector index returns for any query (Vectorize is not run in tests).
let vectorHits: Array<{ id: string; score: number; content: string; type: string }>;

const noul = (score: number) => ({ type: "noul", noul: score });
const OPERATIONS = ["add", "update", "archive", "no_op", "uncertain"];
const operationAnswer = (choice: string) => ({
  operation: { type: "choice", choice, confidence: 0.92,
    probabilities: Object.fromEntries(OPERATIONS.map(action => [action, action === choice ? 0.92 : 0.02])) },
  grounded: noul(0.9), archive: noul(0.9)
});

beforeEach(t => {
  const fixture = sqliteFixture(t as TestContext);
  sqlite = fixture.sqlite;
  invalidateSettingsCache();
  clefCalls = 0;
  vectorHits = [];
  clefAnswers = () => Object.fromEntries(["grounded", "worth", "archive"].map(key => [key, noul(0.9)]));
  env = { DB: fixture.db, CHATBOX_API_KEY: "owner-key",
    DREAM_MODEL: "workers-ai/@cf/openai/gpt-oss-120b",
    AI: { async run(model: string) {
      if (model.includes("bge")) return { data: [[0.1, 0.2, 0.3]] };
      if (model === CLEF_MODEL) {
        clefCalls += 1;
        return { model: "clef", answers: clefAnswers(), usage: { input_tokens: 300, output_tokens: 0 } };
      }
      throw new Error(`no other model should be asked: ${model}`);
    } },
    VECTORIZE: { async upsert() { return {}; }, async deleteByIds() { return {}; },
      async query() { return { matches: vectorHits.map(hit => ({ id: hit.id, score: hit.score,
        metadata: { namespace: "default", ref_id: hit.id, content: hit.content, type: hit.type, status: "active" } })) }; } } };
  globalThis.fetch = async (url: any) => { throw new Error(`unexpected upstream call: ${url}`); };
});

const AT = "2026-09-01T00:00:00.000Z";
const id = (n: number) => `mem_${n.toString(16).padStart(32, "0")}`;
const row = (table: string, key: string) => sqlite.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(key) as any;
const AGENT_EXPLICIT = JSON.stringify({ creation_mode: "agent_explicit", recording_actor: "mcp:synthetic" });

function message(messageId: string, content: string) {
  sqlite.prepare(`INSERT INTO messages (id, conversation_id, namespace, role, content, source, created_at, seq)
    VALUES (?, 'c', 'default', 'user', ?, 'gateway:tester', ?, 0)`).run(messageId, content, new Date().toISOString());
}

type Shape = { type?: string; source?: string; provenance?: string | null; pinned?: number; importance?: number; fact_key?: string; authored_by?: string };
function memory(memoryId: string, content: string, shape: Shape = {}) {
  sqlite.prepare(`INSERT INTO memories (id, namespace, type, content, importance, confidence, status, pinned, tags, source,
    source_message_ids, vector_id, created_at, updated_at, fact_key, version_status, provenance, authored_by)
    VALUES (?, 'default', ?, ?, ?, 0.8, 'active', ?, '[]', ?, '[]', ?, ?, ?, ?, 'current', ?, ?)`)
    .run(memoryId, shape.type ?? "fact", content, shape.importance ?? 0.6, shape.pinned ?? 0, shape.source ?? "dream",
      memoryId, AT, AT, shape.fact_key ?? null, shape.provenance ?? null, shape.authored_by ?? null);
  sqlite.prepare("INSERT INTO memory_lifecycle (memory_id, namespace, fact_key, seen_count) VALUES (?, 'default', ?, 0)")
    .run(memoryId, shape.fact_key ?? null);
}

// What the Resident's web-search learning stores: remember over MCP, type world_fact, a world: key, importance 0.4.
const learned = (key: string): Shape =>
  ({ type: "world_fact", source: "mcp", provenance: AGENT_EXPLICIT, importance: 0.4, fact_key: `world:${key}` });
const handWritten: Shape = { type: "fact", source: "mcp", provenance: AGENT_EXPLICIT };

function candidate(candidateId: string, source: string, target: string | null, type = "fact", provenance: string | null = null) {
  sqlite.prepare(`INSERT INTO memory_candidates (id, namespace, type, content, fact_key, confidence, importance, tags,
    source_message_ids, source, status, target_memory_id, created_at, updated_at, provenance)
    VALUES (?, 'default', ?, '合成提议内容。', NULL, 0.5, 0.6, '[]', '["m1"]', ?, 'pending', ?, ?, ?, ?)`)
    .run(candidateId, type, source, target, AT, AT, provenance);
}

const pendingFor = (target: string) =>
  sqlite.prepare("SELECT source FROM memory_candidates WHERE target_memory_id = ? AND status = 'pending' ORDER BY source")
    .all(target).map((r: any) => r.source);

async function dream(digest: { memories_to_update?: any[]; memories_to_delete?: any[] }) {
  return applyDreamV2(env, {
    namespace: "default", strategy: "upsert", dateLabel: "2026-09-30", messages: [], messageIds: ["m1"],
    digest: { title: "合成", summary: "合成", sections: [], memories_to_add: [], ...digest }, extracted: [], writeDailyDraft: false
  });
}

test("autoRewriteBlock: hand-written memories of other types stay blocked; a world fact may be archived but not rewritten", () => {
  const base = { status: "active", pinned: 0, authored_by: null };
  // Locked: everything that counted as hand-written before still does for every non-world_fact type, for both operations.
  for (const op of ["update", "archive"] as const) {
    assert.equal(autoRewriteBlock({ ...base, type: "fact", source: "mcp" }, op), "target_explicit");
    assert.equal(autoRewriteBlock({ ...base, type: "note", source: "remember_now" }, op), "target_explicit");
    assert.equal(autoRewriteBlock({ ...base, type: "preference", source: "dream", provenance: AGENT_EXPLICIT }, op), "target_explicit");
    assert.equal(autoRewriteBlock({ ...base, type: "event", source: "dream", authored_by: "阿声" }, op), "target_explicit");
    assert.equal(autoRewriteBlock({ ...base, type: "decision", source: "mcp", fact_key: "decision:synthetic" }, op), "target_explicit");
    assert.equal(autoRewriteBlock({ ...base, type: "fact", source: "dream" }, op), null);
    // Pinning still protects a world fact; inactive targets are still out of reach.
    assert.equal(autoRewriteBlock({ ...base, type: "world_fact", source: "mcp", pinned: 1 }, op), "target_pinned");
    assert.equal(autoRewriteBlock({ ...base, type: "world_fact", source: "mcp", status: "archived" }, op), "target_inactive");
  }
  // A world fact written by remember is not hand-written: it may be archived, never rewritten automatically.
  const learnedRow = { ...base, type: "world_fact", source: "mcp", provenance: AGENT_EXPLICIT, fact_key: "world:x" };
  assert.equal(autoRewriteBlock(learnedRow, "archive"), null);
  assert.equal(autoRewriteBlock(learnedRow, "update"), "target_world_fact");
  assert.equal(autoRewriteBlock({ ...learnedRow, source: "dream", provenance: null }, "update"), "target_world_fact");
});

test("Dream proposes removals of learned world facts but no rewrites, and still nothing for hand-written or pinned memories", async () => {
  message("m1", "小雨说合成天文台搬到了新址。");
  memory(id(1), "（2026-08-01 搜网）合成天文台位于旧址。", learned("observatory"));
  memory(id(2), "（2026-08-01 搜网）合成博物馆周一闭馆。", learned("museum"));
  memory(id(3), "小雨喜欢合成天文台。", handWritten);
  memory(id(4), "小雨收藏的合成星图。", handWritten);
  memory(id(5), "（2026-08-01 搜网）合成彗星的周期。", { ...learned("comet"), pinned: 1 });
  memory(id(6), "（2026-08-01 搜网）合成彗星的亮度。", learned("comet-brightness"));

  await dream({
    memories_to_update: [id(1), id(3), id(5)].map(target_id =>
      ({ target_id, content: "合成天文台搬到了新址。", source_message_ids: ["m1"] })),
    memories_to_delete: [id(2), id(4), id(5)].map(target_id => ({ target_id, source_message_ids: ["m1"], reason: "合成：过时" }))
  });

  assert.deepEqual(pendingFor(id(1)), []);
  assert.deepEqual(pendingFor(id(2)), ["dream_delete"]);
  assert.deepEqual(pendingFor(id(3)), []);
  assert.deepEqual(pendingFor(id(4)), []);
  assert.deepEqual(pendingFor(id(5)), []);
  const pending = sqlite.prepare("SELECT source, target_memory_id FROM memory_candidates WHERE status = 'pending'").all() as any[];
  assert.deepEqual(pending.map(r => `${r.source}:${r.target_memory_id}`), [`dream_delete:${id(2)}`]);

  // The daytime rolling pass only takes rewrite targets, so a world fact is never one.
  assert.equal(await writableTarget(env.DB, "default", id(1)), null);
  assert.equal(await writableTarget(env.DB, "default", id(3)), null);
  memory(id(7), "小雨以前常去合成天文台。");
  assert.equal((await writableTarget(env.DB, "default", id(7)))?.id, id(7));
});

test("the night review drops old rewrites of world facts without asking Clef, still auto-archives them, and leaves nothing pending", async () => {
  message("m1", "小雨说合成博物馆已经改成每天开放。");
  memory(id(1), "（2026-08-01 搜网）合成博物馆周一闭馆。", learned("museum"));
  memory(id(2), "（2026-08-01 搜网）合成天文台位于旧址。", learned("observatory"));
  memory(id(3), "小雨每周一去合成博物馆。", handWritten);
  // The removal comes from a real Dream pass; it keeps the world_fact type so the review page shows the right category.
  await dream({ memories_to_delete: [{ target_id: id(1), source_message_ids: ["m1"], reason: "合成：已改成每天开放" }] });
  const removal = sqlite.prepare("SELECT * FROM memory_candidates WHERE target_memory_id = ? AND source = 'dream_delete'").get(id(1)) as any;
  assert.equal(removal.type, "world_fact");
  // Older proposals from before this rule (Dream no longer makes a rewrite of a world fact).
  candidate("up-world", "dream_update", id(2), "world_fact");
  candidate("del-hand", "dream_delete", id(3));
  candidate("up-hand", "dream_update", id(3));
  const worldBefore = JSON.stringify([row("memories", id(2)),
    sqlite.prepare("SELECT * FROM memory_lifecycle WHERE memory_id = ?").get(id(2))]);

  const result = await runCandidateJudge(env, "default");
  assert.deepEqual([result.approved, result.discarded, result.kept, result.failed], [1, 3, 0, 0]);
  assert.equal(clefCalls, 1); // only the removal
  assert.equal(row("memories", id(1)).status, "archived");
  assert.equal(row("memory_candidates", removal.id).status, "approved");

  // The rewrite proposal is discarded with its reason; the world fact is byte-for-byte unchanged.
  assert.equal(row("memory_candidates", "up-world").status, "discarded");
  assert.equal(parseJudgeNote(row("memory_candidates", "up-world").decision_note)?.judgedBy, "clef");
  assert.match(parseJudgeNote(row("memory_candidates", "up-world").decision_note)?.reason ?? "", /世界知识/);
  assert.equal(JSON.stringify([row("memories", id(2)),
    sqlite.prepare("SELECT * FROM memory_lifecycle WHERE memory_id = ?").get(id(2))]), worldBefore);

  // Hand-written memories: nothing changed from before.
  assert.equal(row("memories", id(3)).status, "active");
  assert.equal(row("memory_candidates", "del-hand").status, "discarded");
  assert.equal(row("memory_candidates", "up-hand").status, "discarded");

  // Nothing is left on the review page.
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS n FROM memory_candidates WHERE status = 'pending'").get() as any).n, 0);

  // Undoing the dropped rewrite would make the automatic pass rewrite the world fact after all: refused.
  const undo = await worker.fetch(new Request("https://aelios.test/v1/candidates/up-world/undo?namespace=default", {
    method: "POST", headers: { authorization: "Bearer owner-key", "content-type": "application/json" }, body: "{}" }),
  env, { waitUntil() {} } as any);
  assert.equal(undo.status, 409);
  assert.match((await undo.json() as any).error.message, /世界知识/);
  assert.equal(row("memory_candidates", "up-world").status, "discarded");
  assert.equal(JSON.stringify([row("memories", id(2)),
    sqlite.prepare("SELECT * FROM memory_lifecycle WHERE memory_id = ?").get(id(2))]), worldBefore);
});

test("an unfamiliar Dream operation may archive a learned world fact, not rewrite it, and still not touch a hand source", async () => {
  message("m1", "小雨说合成博物馆已经改成每天开放。");
  memory(id(1), "（2026-08-01 搜网）合成博物馆周一闭馆。", learned("museum"));
  memory(id(2), "小雨在后台手动记下的合成门票号。", { type: "fact", source: "manual" });
  memory(id(3), "（2026-08-01 搜网）合成天文台位于旧址。", learned("observatory"));
  const op = (target: string) => JSON.stringify({ creation_mode: "dream_derived", recording_actor: "rolling_dream",
    attributed_actor: "user", evidence_relation: "paraphrase", completeness: "partial", inputs: ["message:m1"],
    proposed_operation: { reported_op: "retire_old_fact", target: { id: target, revision: AT } } });
  candidate("op-world", UNCLASSIFIED_DREAM_SOURCE, null, "fact", op(id(1)));
  candidate("op-manual", UNCLASSIFIED_DREAM_SOURCE, null, "fact", op(id(2)));
  candidate("op-world-update", UNCLASSIFIED_DREAM_SOURCE, null, "fact", op(id(3)));

  clefAnswers = () => operationAnswer("archive");
  await runCandidateJudge(env, "default", { limit: 2 });
  assert.equal(row("memories", id(1)).status, "archived");
  assert.equal(row("memory_candidates", "op-world").status, "approved");
  // manual is a hand source: that path kept protecting it and still does, same as before.
  assert.equal(row("memories", id(2)).status, "active");
  assert.equal(row("memory_candidates", "op-manual").decision_note, "operation_target_unavailable");

  // Classified as a rewrite of a world fact: the proposal is dropped with its reason, not left pending.
  const before = JSON.stringify(row("memories", id(3)));
  const manualBefore = row("memory_candidates", "op-manual").decision_note;
  clefAnswers = () => operationAnswer("update");
  const calls = clefCalls;
  await runCandidateJudge(env, "default");
  assert.equal(JSON.stringify(row("memories", id(3))), before);
  const dropped = row("memory_candidates", "op-world-update");
  assert.equal(dropped.status, "discarded");
  assert.equal(parseJudgeNote(dropped.decision_note)?.reason, "要改的那条记忆是世界知识，自动整理只归档世界知识、不改写它，提议作废");
  // The hand-source proposal keeps its old handling: held pending, same note.
  assert.equal(row("memory_candidates", "op-manual").status, "pending");
  assert.equal(row("memory_candidates", "op-manual").decision_note, manualBefore);

  // Next night: Clef is asked about the held hand-source proposal again (unchanged behaviour), never about the dropped one.
  const second = clefCalls - calls;
  await runCandidateJudge(env, "default");
  assert.equal(clefCalls - calls - second, 1);
  assert.equal(row("memory_candidates", "op-world-update").status, "discarded");
  assert.equal(JSON.stringify(row("memories", id(3))), before);
});

test("daytime rolling: explicit writes keep world facts, marked, with their own quota", async () => {
  const at = "2026-09-02T10:00:00.000Z";
  // Seven of each, written a second apart: each kind keeps its five newest; world facts no longer crowd out the others.
  for (let i = 0; i < 14; i += 1) {
    const type = i < 7 ? "fact" : "world_fact";
    const created = new Date(Date.parse(at) + (i % 7) * 1000).toISOString();
    sqlite.prepare(`INSERT INTO memories (id, namespace, type, content, importance, confidence, status, pinned, tags, source,
      source_message_ids, vector_id, created_at, updated_at, version_status, provenance)
      VALUES (?, 'default', ?, ?, 0.6, 0.8, 'active', 0, '[]', 'mcp', '[]', ?, ?, ?, 'current', ?)`)
      .run(id(i + 1), type, `合成内容 ${type} ${i}`, id(i + 1), created, created, AGENT_EXPLICIT);
  }
  const writes = await rollingExplicitWrites(env, "default", [{ created_at: at } as any, { created_at: new Date(Date.parse(at) + 7000).toISOString() } as any]);
  assert.deepEqual(writes.filter(w => !w.type).map(w => w.id), [7, 6, 5, 4, 3].map(id));
  assert.deepEqual(writes.filter(w => w.type).map(w => w.id), [14, 13, 12, 11, 10].map(id));
  assert.ok(writes.filter(w => w.type).every(w => w.type === "world_fact"));
  assert.equal(writes.find(w => w.id === id(7))?.type, undefined);
});

test("nightly Dream still sees world facts among the existing memories", async () => {
  memory(id(1), "小雨喜欢合成乌龙茶。");
  memory(id(2), "（2026-08-01 搜网）合成乌龙茶产自合成山。", learned("tea"));
  // Fallback listing (no usable query) and the relevance search both include world facts.
  const listed = await selectDreamMemoryContext(env, { namespace: "default", messages: [], limit: 10 });
  assert.deepEqual(listed.map(m => m.id).sort(), [id(1), id(2)]);
  vectorHits = [{ id: id(2), score: 0.9, content: row("memories", id(2)).content, type: "world_fact" }];
  const searched = await selectDreamMemoryContext(env, { namespace: "default", limit: 10,
    messages: [{ id: "m1", role: "user", content: "合成乌龙茶是哪里产的？", created_at: AT } as any] });
  assert.ok(searched.some(m => m.id === id(2) && m.type === "world_fact"));
});

async function mcp(name: string, args: Record<string, unknown> = {}) {
  const response = await worker.fetch(new Request("https://aelios.test/mcp", { method: "POST",
    headers: { authorization: "Bearer owner-key", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }),
  env, { waitUntil() {} } as any);
  return (await response.json() as any).result.structuredContent;
}

test("list_memories and wake_up keep world knowledge apart; type=world_fact still lists it", async () => {
  memory(id(1), "小雨喜欢合成乌龙茶。", { importance: 0.5 });
  memory(id(2), "（2026-08-01 搜网）合成乌龙茶产自合成山。", { ...learned("tea"), importance: 0.9 });
  memory(id(3), "小雨养了一只合成猫。", { type: "relationship", importance: 0.3 });

  const listed = await mcp("list_memories");
  assert.deepEqual(listed.data.map((m: any) => m.id), [id(1), id(3)]);
  const world = await mcp("list_memories", { type: "world_fact" });
  assert.deepEqual(world.data.map((m: any) => m.id), [id(2)]);
  const facts = await mcp("list_memories", { type: "fact" });
  assert.deepEqual(facts.data.map((m: any) => m.id), [id(1)]);

  const awake = await mcp("wake_up");
  assert.deepEqual(awake.data.core.map((m: any) => m.id), [id(1), id(3)]);
});

test("REST list keeps its default and can leave world knowledge out; the space count leaves it out", async () => {
  memory(id(1), "小雨喜欢合成乌龙茶。");
  memory(id(2), "（2026-08-01 搜网）合成乌龙茶产自合成山。", learned("tea"));
  const get = async (path: string) => (await (await worker.fetch(new Request(`https://aelios.test${path}`, {
    headers: { authorization: "Bearer owner-key" } }), env, { waitUntil() {} } as any)).json()) as any;

  assert.deepEqual((await get("/v1/memory?namespace=default")).data.map((m: any) => m.id).sort(), [id(1), id(2)]);
  assert.deepEqual((await get("/v1/memory?namespace=default&exclude_type=world_fact")).data.map((m: any) => m.id), [id(1)]);
  assert.deepEqual((await get("/v1/memory?namespace=default&type=world_fact")).data.map((m: any) => m.id), [id(2)]);
  // type wins when both are given.
  assert.deepEqual((await get("/v1/memory?namespace=default&type=world_fact&exclude_type=world_fact")).data.map((m: any) => m.id), [id(2)]);
  assert.deepEqual((await get("/v1/memory?namespace=default&type=fact&exclude_type=fact")).data.map((m: any) => m.id), [id(1)]);

  // A space holding only world facts is still listed, with 0; order stays by count then name.
  for (const [memoryId, namespace, type] of [["w1", "zz-world-only", "world_fact"], ["w2", "zz-world-only", "world_fact"],
    ["a1", "aa-one", "fact"], ["a2", "aa-one", "world_fact"]]) {
    sqlite.prepare(`INSERT INTO memories (id, namespace, type, content, importance, confidence, status, pinned, tags, source,
      source_message_ids, created_at, updated_at, version_status) VALUES (?, ?, ?, '合成', 0.5, 0.8, 'active', 0, '[]', 'dream', '[]', ?, ?, 'current')`)
      .run(memoryId, namespace, type, AT, AT);
  }
  assert.deepEqual((await get("/api/gateway/spaces")).spaces, [
    { namespace: "aa-one", memories: 1 }, { namespace: "default", memories: 1 }, { namespace: "zz-world-only", memories: 0 }
  ]);
});

test("admin page: 全部 and the memory-library capacity do not count world knowledge", async () => {
  const paths: string[] = [];
  const app = runInNewContext(`${ADMIN_APP_SCRIPT}\nmemoryAdmin()`, {
    localStorage: { getItem: () => null, setItem() {} },
    location: { origin: "https://aelios.test" }, URLSearchParams,
    document: { documentElement: { dataset: {} } }, window: { setTimeout() {} }
  });
  app.icons = () => {};
  app.request = async (path: string) => { paths.push(path); return { data: [] }; };
  app.stats = { memory_type_counts: [{ type: "fact", count: 3 }, { type: "note", count: 2 }, { type: "world_fact", count: 40 }] };

  assert.equal(app.typeCount("all"), 5);
  assert.equal(app.capacityUsed(), 5);
  assert.equal(app.typeCount("world_fact"), 40);

  app.memoryType = "all";
  await app.loadMemories();
  assert.match(paths.at(-1) ?? "", /exclude_type=world_fact/);
  app.memoryType = "fact";
  await app.loadMemories();
  assert.doesNotMatch(paths.at(-1) ?? "", /exclude_type/);
  assert.match(paths.at(-1) ?? "", /type=fact/);
});

// The Resident's web-search learning writes the same world: key again when it learns about the same thing.
const learn = (content: string, key = "world:lighthouse", extra: Record<string, unknown> = {}) =>
  mcp("remember", { content, fact_key: key, type: "world_fact", tags: ["搜网"], importance: 0.4, ...extra });
const activeWithKey = (key: string) => sqlite.prepare(`SELECT m.id FROM memories m LEFT JOIN memory_lifecycle lc ON lc.memory_id = m.id
  WHERE m.status = 'active' AND COALESCE(m.fact_key, lc.fact_key) = ?`).all(key).map((r: any) => r.id);

test("learning the same world: key again replaces the world fact with the new wording", async () => {
  const first = await learn("（2026-08-01 搜网）合成灯塔高 30 米。");
  assert.deepEqual(first.data, { id: first.data.id, created: true, replaced: null, action: "created" });
  assert.equal(row("memories", first.data.id).type, "world_fact");
  const second = await learn("（2026-08-02 搜网）合成灯塔高 32 米。（synthetic.example）", "world:lighthouse", { tags: ["搜网", "灯塔"], importance: 0.5 });
  // The existing "replaced" shape, not needs_decision.
  assert.deepEqual(Object.keys(second.data).sort(), ["action", "created", "id", "replaced"]);
  assert.equal(second.data.action, "replaced");
  assert.equal(second.data.created, true);
  assert.equal(second.data.replaced, first.data.id);
  const fresh = row("memories", second.data.id);
  assert.equal(fresh.type, "world_fact");
  assert.equal(fresh.content, "（2026-08-02 搜网）合成灯塔高 32 米。（synthetic.example）");
  assert.deepEqual(JSON.parse(fresh.tags), ["搜网", "灯塔"]);
  assert.equal(fresh.importance, 0.5);
  assert.equal(row("memories", first.data.id).status, "superseded");
  assert.deepEqual(activeWithKey("world:lighthouse"), [second.data.id]);
  // A long new wording is a fresh write, not held to the rewrite limit.
  const long = await learn(`（2026-08-03 搜网）${"合成灯塔的说明。".repeat(30)}（synthetic.example）`);
  assert.equal(long.data.action, "replaced");
  assert.deepEqual(activeWithKey("world:lighthouse"), [long.data.id]);
});

test("learning the same world fact word for word reuses it and restarts its 60-day idle clock", async () => {
  const OLD = "2026-01-01T00:00:00.000Z";
  memory(id(1), "（2026-08-01 搜网）合成灯塔高 30 米。", { ...learned("lighthouse"), importance: 0.4 });
  sqlite.prepare("UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?").run(OLD, OLD, id(1));
  const cutoff = "2026-03-01T00:00:00.000Z";
  assert.deepEqual((await listStaleWorldFacts(env.DB, "default", cutoff)).map(r => r.id), [id(1)]);
  const again = await learn("（2026-08-01 搜网）合成灯塔高 30 米。");
  assert.deepEqual(again.data, { id: id(1), created: false, replaced: null, action: "reused" });
  // The idle clock runs from last_seen_at; updated_at (when the content last changed) is left alone.
  assert.equal(row("memories", id(1)).updated_at, OLD);
  const lc = sqlite.prepare("SELECT last_seen_at, seen_count FROM memory_lifecycle WHERE memory_id = ?").get(id(1)) as any;
  assert.ok(lc.last_seen_at > cutoff);
  assert.equal(lc.seen_count, 1);
  assert.deepEqual(await listStaleWorldFacts(env.DB, "default", cutoff), []);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS n FROM memories").get() as any).n, 1);
});

test("a pinned world fact, a similar world fact under another key, and private memories still answer needs_decision", async () => {
  memory(id(1), "（2026-08-01 搜网）合成灯塔高 30 米。", { ...learned("lighthouse"), pinned: 1 });
  const pinned = await learn("（2026-08-02 搜网）合成灯塔高 32 米。");
  assert.equal(pinned.data.action, "needs_decision");
  assert.deepEqual(pinned.data.candidates.map((c: any) => c.id), [id(1)]);
  assert.equal(row("memories", id(1)).status, "active");

  memory(id(2), "（2026-08-01 搜网）合成钟楼高 40 米。", learned("clocktower"));
  vectorHits = [{ id: id(2), score: 0.95, content: row("memories", id(2)).content, type: "world_fact" }];
  const similar = await learn("（2026-08-02 搜网）合成钟楼高 41 米。", "world:clock-tower");
  assert.equal(similar.data.action, "needs_decision");
  assert.deepEqual(similar.data.candidates.map((c: any) => c.id), [id(2)]);
  assert.equal(row("memories", id(2)).status, "active");
  vectorHits = [];

  // Not world knowledge: the same key still asks first, as before.
  memory(id(3), "小雨的合成灯塔照片在相册里。", { type: "fact", source: "mcp", fact_key: "photo:lighthouse" });
  const own = await mcp("remember", { content: "小雨的合成灯塔照片在云盘里。", fact_key: "photo:lighthouse" });
  assert.equal(own.data.action, "needs_decision");
  assert.equal(row("memories", id(3)).status, "active");
  // A world fact written under a key held by a private memory does not touch it (no cross-category refresh).
  memory(id(4), "小雨记下的合成港口笔记。", { type: "fact", source: "mcp", fact_key: "world:harbor" });
  const crossed = await learn("（2026-08-02 搜网）合成港口水深 12 米。", "world:harbor");
  assert.equal(crossed.data.action, "created");
  assert.equal(row("memories", id(4)).status, "active");
  // replaces and save_new keep their meaning.
  const separate = await learn("（2026-08-03 搜网）合成灯塔高 33 米。", "world:lighthouse", { save_new: true });
  assert.equal(separate.data.action, "created");
  assert.equal(row("memories", id(1)).status, "active");
});

const ask = (content: string, extra: Record<string, unknown> = {}) => mcp("remember", { content, ...extra });
const count = () => (sqlite.prepare("SELECT COUNT(*) AS n FROM memories WHERE status = 'active'").get() as any).n;

test("dedup does not cross categories: a similar world fact does not hold back a private memory, nor the other way round", async () => {
  memory(id(1), "（2026-08-01 搜网）合成乌龙茶产自合成山，春茶最香。", learned("tea"));
  memory(id(2), "小雨最喜欢合成山的春茶。");

  // A private memory that only resembles a world fact is written (on the previous code: needs_decision).
  vectorHits = [{ id: id(1), score: 0.93, content: row("memories", id(1)).content, type: "world_fact" }];
  const privateWrite = await ask("小雨说合成山春茶是她的最爱。", { type: "preference" });
  assert.equal(privateWrite.data.action, "created");

  // A world fact that only resembles a private memory is written too.
  vectorHits = [{ id: id(2), score: 0.93, content: row("memories", id(2)).content, type: "fact" }];
  const worldWrite = await ask("（2026-08-02 搜网）合成山春茶四月采摘。", { type: "world_fact", fact_key: "world:tea-harvest", importance: 0.4 });
  assert.equal(worldWrite.data.action, "created");
  assert.equal(row("memories", worldWrite.data.id).type, "world_fact");

  // The same exact text in the other category is not a duplicate either.
  vectorHits = [];
  const sameText = await ask(row("memories", id(1)).content, { type: "fact" });
  assert.equal(sameText.data.action, "created");
  assert.notEqual(sameText.data.id, id(1));
  assert.equal(row("memories", sameText.data.id).type, "fact");

  // Within one category dedup works as before.
  vectorHits = [{ id: id(2), score: 0.93, content: row("memories", id(2)).content, type: "fact" }];
  assert.equal((await ask("小雨很爱合成山的春茶。", { type: "fact" })).data.action, "needs_decision");
  vectorHits = [{ id: id(1), score: 0.93, content: row("memories", id(1)).content, type: "world_fact" }];
  const worldDup = await ask("（2026-08-03 搜网）合成乌龙茶产自合成山。", { type: "world_fact", fact_key: "world:tea-origin" });
  assert.equal(worldDup.data.action, "needs_decision");
  assert.deepEqual(worldDup.data.candidates.map((c: any) => c.id), [id(1)]);
  assert.equal(count(), 5);
});

test("a fact_key shared across categories does not make one hold back the other", async () => {
  memory(id(1), "（2026-08-01 搜网）合成灯塔高 30 米。", learned("lighthouse"));
  const write = await ask("小雨想去合成灯塔看日落。", { type: "fact", fact_key: "world:lighthouse" });
  assert.equal(write.data.action, "created");
  assert.equal(row("memories", id(1)).status, "active");
  // The key stays with the memory that had it; the new one is stored without it (fact_key is unique among active rows).
  assert.equal(row("memories", write.data.id).fact_key, null);
});

test("import dedup gate compares within one category", async () => {
  memory(id(1), "（2026-08-01 搜网）合成乌龙茶产自合成山。", learned("tea"));
  memory(id(2), "小雨最喜欢合成山的春茶。");
  vectorHits = [
    { id: id(1), score: 0.95, content: row("memories", id(1)).content, type: "world_fact" },
    { id: id(2), score: 0.9, content: row("memories", id(2)).content, type: "fact" }
  ];
  assert.equal((await findSimilarActiveMemory(env, { namespace: "default", content: "小雨爱喝合成山春茶。" }))?.memory.id, id(2));
  assert.equal((await findSimilarActiveMemory(env, { namespace: "default", content: "合成山产茶。", worldKnowledge: true }))?.memory.id, id(1));
});

test("remember with replaces across categories: the new version takes the type it was written with", async () => {
  memory(id(1), "（2026-08-01 搜网）合成灯塔高 30 米。", learned("lighthouse"));
  memory(id(2), "小雨想去合成灯塔。");
  memory(id(3), "（2026-08-01 搜网）合成灯塔建于 1900 年。", learned("lighthouse-year"));

  const toPrivate = await ask("小雨上周登上了合成灯塔。", { type: "event", replaces: id(1) });
  assert.equal(toPrivate.data.action, "replaced");
  assert.equal(row("memories", toPrivate.data.id).type, "event");
  assert.equal(row("memories", id(1)).status, "superseded");

  const toWorld = await ask("（2026-08-02 搜网）合成灯塔开放登顶。", { type: "world_fact", replaces: id(2) });
  assert.equal(row("memories", toWorld.data.id).type, "world_fact");

  // Without a type the replaced memory's type is kept, as the tool documents.
  const inherited = await ask("（2026-08-02 搜网）合成灯塔建于 1901 年。", { replaces: id(3) });
  assert.equal(row("memories", inherited.data.id).type, "world_fact");
});

test("a world fact written onto a fact_key that an ordinary memory holds: written, without the key (current behaviour)", async () => {
  memory(id(1), "小雨的合成灯塔计划。", { fact_key: "world:lighthouse" });
  const write = await ask("（2026-08-02 搜网）合成灯塔高 30 米。", { type: "world_fact", fact_key: "world:lighthouse", importance: 0.4 });
  assert.equal(write.data.action, "created");
  assert.equal(row("memories", write.data.id).type, "world_fact");
  assert.equal(row("memories", write.data.id).fact_key, null);
  assert.equal(row("memories", id(1)).fact_key, "world:lighthouse");
  assert.equal(row("memories", id(1)).content, "小雨的合成灯塔计划。");
});

const entry = (content: string, extra: Record<string, unknown> = {}) => ({ kind: "memory", content, type: "fact", date: null,
  createdAt: null, tags: [], factKey: null, importance: null, confidence: null, pinned: false, ...extra }) as any;

test("entry import does not treat a world fact as a duplicate or as the holder of its key", async () => {
  memory(id(1), "（2026-08-01 搜网）合成灯塔高 30 米。", learned("lighthouse"));
  const worldBefore = JSON.stringify(row("memories", id(1)));
  const result = await importMemoryEntries(env, { namespace: "default", importId: "imp-1", mode: "direct", entries: [
    entry("（2026-08-01 搜网）合成灯塔高 30 米。"),
    entry("小雨说合成灯塔太高了。", { factKey: "world:lighthouse" })
  ] });
  assert.deepEqual(result.items.map(item => item.action), ["created", "created"]);
  // The world fact is byte-for-byte unchanged; the imports are ordinary memories under their own keys.
  assert.equal(JSON.stringify(row("memories", id(1))), worldBefore);
  for (const item of result.items) {
    const written = row("memories", String(item.memory_id));
    assert.equal(written.type, "fact");
    assert.match(written.fact_key, /^import:fact:/);
  }
  // Within ordinary memories the exact-text and key checks still apply.
  const again = await importMemoryEntries(env, { namespace: "default", importId: "imp-2", mode: "direct", entries: [
    entry("（2026-08-01 搜网）合成灯塔高 30 米。"),
    entry("小雨说合成灯塔太高了。")
  ] });
  assert.deepEqual(again.items.map(item => item.action), ["duplicate", "duplicate"]);
});

test("review-mode dedup never rewrites a hand-written memory or a world fact, even when Clef says update", async () => {
  message("m1", "小雨说合成咖啡店改成晚上十点关门。");
  const evidence = [row("messages", "m1")];
  // Clef answers "update" to every comparison it is asked about.
  clefAnswers = () => Object.fromEntries(Array.from({ length: 10 }, (_, i) => [[`same_${i}`, noul(0.01)], [`update_${i}`, noul(0.99)]]).flat());
  const targets: Array<[string, Shape]> = [
    ["source mcp", { source: "mcp" }],
    ["source manual", { source: "manual" }],
    ["source api", { source: "api" }],
    ["source remember_now", { source: "remember_now" }],
    ["signed", { authored_by: "阿声" }],
    ["agent_explicit", { provenance: AGENT_EXPLICIT }],
    ["world fact", learned("cafe")]
  ];
  for (const [i, [label, shape]] of targets.entries()) {
    const target = id(i + 1);
    memory(target, `合成咖啡店晚上九点关门（${label}）。`, shape);
    const before = JSON.stringify([row("memories", target), sqlite.prepare("SELECT * FROM memory_lifecycle WHERE memory_id = ?").get(target)]);
    vectorHits = [{ id: target, score: 0.95, content: row("memories", target).content, type: shape.type ?? "fact" }];
    const world = shape.type === "world_fact";
    const result = await writeMemory(env, { namespace: "default", content: `合成咖啡店改成晚上十点关门（${label}）。`,
      type: world ? "world_fact" : "fact", allowWorldFact: world, mode: "review", evidence, source: "judge", sourceMessageIds: ["m1"], dropIfHandWritten: true });
    // Automatic review (dropIfHandWritten). A hand-written memory is neither rewritten nor shadowed by a second copy: the write reports it as covered and the
    // caller drops the proposal. A world fact is not hand-written: it is still not rewritten, and the new text is kept.
    assert.equal(result.action, world ? "created" : "covered_by_handwritten", label);
    if (!world) assert.equal(result.id, target, label);
    assert.equal(JSON.stringify([row("memories", target), sqlite.prepare("SELECT * FROM memory_lifecycle WHERE memory_id = ?").get(target)]), before, label);
  }
  // Control: the same answer does rewrite an ordinary Dream memory, so the mock would have caught a rewrite.
  memory(id(50), "合成咖啡店晚上九点关门（普通）。");
  vectorHits = [{ id: id(50), score: 0.95, content: row("memories", id(50)).content, type: "fact" }];
  const control = await writeMemory(env, { namespace: "default", content: "合成咖啡店改成晚上十点关门（普通）。",
    type: "fact", mode: "review", evidence, source: "judge", sourceMessageIds: ["m1"] });
  assert.equal(control.action, "replaced");
  assert.equal(row("memories", id(50)).status, "superseded");
});
