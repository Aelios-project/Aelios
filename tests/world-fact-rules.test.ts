import { strict as assert } from "node:assert";
import { test, beforeEach, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { timingSafeEqual } from "node:crypto";
import worker from "../src/index";
import { ADMIN_APP_SCRIPT } from "../src/api/admin/ui";
import { runInNewContext } from "node:vm";
import { invalidateSettingsCache } from "../src/gateway/config";
import { runCandidateJudge } from "../src/memory/candidateJudge";
import { CLEF_MODEL } from "../src/memory/clefJudge";
import { applyDreamV2 } from "../src/memory/dream/lifecyclePhase";
import { UNCLASSIFIED_DREAM_SOURCE } from "../src/memory/provenance";
import { autoRewriteBlock } from "../src/memory/rewriteGuard";
import { writableTarget } from "../src/memory/rolling/episodes";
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
    VECTORIZE: { async upsert() { return {}; }, async deleteByIds() { return {}; }, async query() { return { matches: [] }; } } };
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

type Shape = { type?: string; source?: string; provenance?: string | null; pinned?: number; importance?: number; fact_key?: string };
function memory(memoryId: string, content: string, shape: Shape = {}) {
  sqlite.prepare(`INSERT INTO memories (id, namespace, type, content, importance, confidence, status, pinned, tags, source,
    source_message_ids, vector_id, created_at, updated_at, fact_key, version_status, provenance)
    VALUES (?, 'default', ?, ?, ?, 0.8, 'active', ?, '[]', ?, '[]', ?, ?, ?, ?, 'current', ?)`)
    .run(memoryId, shape.type ?? "fact", content, shape.importance ?? 0.6, shape.pinned ?? 0, shape.source ?? "dream",
      memoryId, AT, AT, shape.fact_key ?? null, shape.provenance ?? null);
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

test("autoRewriteBlock: a hand-written memory of any other type is still blocked, a world fact written by remember is not", () => {
  const base = { status: "active", pinned: 0, authored_by: null };
  // Locked: everything that counted as hand-written before still does for every non-world_fact type.
  assert.equal(autoRewriteBlock({ ...base, type: "fact", source: "mcp" }), "target_explicit");
  assert.equal(autoRewriteBlock({ ...base, type: "note", source: "remember_now" }), "target_explicit");
  assert.equal(autoRewriteBlock({ ...base, type: "preference", source: "dream", provenance: AGENT_EXPLICIT }), "target_explicit");
  assert.equal(autoRewriteBlock({ ...base, type: "event", source: "dream", authored_by: "阿声" }), "target_explicit");
  assert.equal(autoRewriteBlock({ ...base, type: "decision", source: "mcp", fact_key: "decision:synthetic" }), "target_explicit");
  assert.equal(autoRewriteBlock({ ...base, type: "fact", source: "dream" }), null);
  // World knowledge follows its own rules, whichever channel wrote it.
  assert.equal(autoRewriteBlock({ ...base, type: "world_fact", source: "mcp", provenance: AGENT_EXPLICIT, fact_key: "world:x" }), null);
  assert.equal(autoRewriteBlock({ ...base, type: "world_fact", source: "remember_now" }), null);
  // Pinning is still the person's say-so; inactive targets are still out of reach.
  assert.equal(autoRewriteBlock({ ...base, type: "world_fact", source: "mcp", pinned: 1 }), "target_pinned");
  assert.equal(autoRewriteBlock({ ...base, type: "world_fact", source: "mcp", status: "archived" }), "target_inactive");
});

test("Dream may propose changes to a learned world fact but still none to a hand-written or pinned memory", async () => {
  message("m1", "小雨说合成天文台搬到了新址。");
  memory(id(1), "（2026-08-01 搜网）合成天文台位于旧址。", learned("observatory"));
  memory(id(2), "（2026-08-01 搜网）合成博物馆周一闭馆。", learned("museum"));
  memory(id(3), "小雨喜欢合成天文台。", handWritten);
  memory(id(4), "小雨收藏的合成星图。", handWritten);
  memory(id(5), "（2026-08-01 搜网）合成彗星的周期。", { ...learned("comet"), pinned: 1 });

  await dream({
    memories_to_update: [id(1), id(3), id(5)].map(target_id =>
      ({ target_id, content: "合成天文台搬到了新址。", source_message_ids: ["m1"] })),
    memories_to_delete: [id(2), id(4)].map(target_id => ({ target_id, source_message_ids: ["m1"], reason: "合成：过时" }))
  });

  assert.deepEqual(pendingFor(id(1)), ["dream_update"]);
  assert.deepEqual(pendingFor(id(2)), ["dream_delete"]);
  assert.deepEqual(pendingFor(id(3)), []);
  assert.deepEqual(pendingFor(id(4)), []);
  assert.deepEqual(pendingFor(id(5)), []);
  // An update of world knowledge stays world knowledge.
  const update = sqlite.prepare("SELECT type FROM memory_candidates WHERE target_memory_id = ?").get(id(1)) as any;
  assert.equal(update.type, "world_fact");

  // The daytime rolling pass picks its update targets by the same rule.
  assert.equal((await writableTarget(env.DB, "default", id(1)))?.id, id(1));
  assert.equal(await writableTarget(env.DB, "default", id(3)), null);
  assert.equal(await writableTarget(env.DB, "default", id(5)), null);
});

test("the night review may archive a learned world fact, holds a rewrite of one for a person, and still drops hand-written targets", async () => {
  message("m1", "小雨说合成博物馆已经改成每天开放。");
  memory(id(1), "（2026-08-01 搜网）合成博物馆周一闭馆。", learned("museum"));
  memory(id(2), "（2026-08-01 搜网）合成天文台位于旧址。", learned("observatory"));
  memory(id(3), "小雨每周一去合成博物馆。", handWritten);
  candidate("del-world", "dream_delete", id(1), "world_fact");
  candidate("up-world", "dream_update", id(2), "world_fact");
  candidate("del-hand", "dream_delete", id(3));
  candidate("up-hand", "dream_update", id(3));

  const result = await runCandidateJudge(env, "default");
  assert.deepEqual([result.approved, result.discarded, result.kept, result.failed], [1, 2, 1, 0]);
  // Clef is asked only about the removal; the rewrite of world knowledge waits without a model call.
  assert.equal(clefCalls, 1);
  assert.equal(row("memories", id(1)).status, "archived");
  assert.equal(row("memory_candidates", "del-world").status, "approved");

  assert.equal(row("memories", id(2)).status, "active");
  assert.equal(row("memories", id(2)).content, "（2026-08-01 搜网）合成天文台位于旧址。");
  assert.equal(row("memory_candidates", "up-world").status, "pending");
  assert.equal(row("memory_candidates", "up-world").decision_note, "world_fact_update_held");

  // Hand-written memories: nothing changed from before.
  assert.equal(row("memories", id(3)).status, "active");
  assert.equal(row("memory_candidates", "del-hand").status, "discarded");
  assert.equal(row("memory_candidates", "up-hand").status, "discarded");

  // Later nights skip the held rewrite instead of letting it take a slot every night; it waits on the review page.
  const again = await runCandidateJudge(env, "default");
  assert.equal(again.reason, "no_candidates");
  assert.equal(clefCalls, 1);
  assert.equal(row("memory_candidates", "up-world").status, "pending");
});

test("an unfamiliar Dream operation may archive a learned world fact, but not a memory from a hand source", async () => {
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
  // manual is a hand source: that path kept protecting it and still does.
  assert.equal(row("memories", id(2)).status, "active");
  assert.equal(row("memory_candidates", "op-manual").status, "pending");
  assert.equal(row("memory_candidates", "op-manual").decision_note, "operation_target_unavailable");

  clefAnswers = () => operationAnswer("update");
  await runCandidateJudge(env, "default");
  assert.equal(row("memories", id(3)).status, "active");
  assert.equal(row("memory_candidates", "op-world-update").status, "pending");
  assert.equal(row("memory_candidates", "op-world-update").decision_note, "world_fact_update_held");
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
  assert.deepEqual((await get("/api/gateway/spaces")).spaces, [{ namespace: "default", memories: 1 }]);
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

test("remember with type=world_fact and an existing key answers needs_decision and writes nothing (current behaviour)", async () => {
  const first = await mcp("remember", { content: "（2026-08-01 搜网）合成灯塔高 30 米。", fact_key: "world:lighthouse",
    type: "world_fact", tags: ["搜网"], importance: 0.4 });
  assert.equal(first.data.action, "created");
  assert.equal(row("memories", first.data.id).type, "world_fact");
  const second = await mcp("remember", { content: "（2026-08-02 搜网）合成灯塔高 32 米。", fact_key: "world:lighthouse",
    type: "world_fact", tags: ["搜网"], importance: 0.4 });
  assert.equal(second.data.action, "needs_decision");
  assert.equal(second.data.created, false);
  assert.equal(second.data.id, null);
  assert.deepEqual(second.data.candidates.map((c: any) => c.id), [first.data.id]);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS n FROM memories").get() as any).n, 1);
});
