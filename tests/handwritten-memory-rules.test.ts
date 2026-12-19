import { strict as assert } from "node:assert";
import { test, beforeEach, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { timingSafeEqual } from "node:crypto";
import worker from "../src/index";
import { expireOldMemories, listHardDeletableMemories } from "../src/db/retention";
import { runCandidateJudge } from "../src/memory/candidateJudge";
import { CLEF_MODEL } from "../src/memory/clefJudge";
import { applyDreamV2 } from "../src/memory/dream/lifecyclePhase";
import { runMonthlyMemoryReview } from "../src/memory/dream/monthlyReview";
import { extractDreamMemoriesFromMessages } from "../src/memory/dreamExtract";
import { DREAM_MONTHLY_REVIEW_SOURCE, UNCLASSIFIED_DREAM_SOURCE } from "../src/memory/provenance";
import { extractDecisionFallback } from "../src/memory/currentState/extract";
import { autoRewriteBlock, handWrittenSql, isHandWrittenMemory } from "../src/memory/rewriteGuard";
import { rollingExplicitWrites, rollingRecallHits } from "../src/memory/rolling/payload";
import { writeMemory } from "../src/memory/writePolicy";
import { sqliteFixture } from "./support/sqlite";

// Hand-written memories (remember, the memory page, 「记住：…」, signed or explicit provenance; never world_fact) follow
// one rule everywhere: automatic tidying never rewrites them or files a second copy, they never expire from disuse,
// and the monthly review leaves them alone. Synthetic data only.
(crypto.subtle as any).timingSafeEqual = (a: Uint8Array, b: Uint8Array) => timingSafeEqual(a, b);
let sqlite: DatabaseSync;
let env: any;
let clefQueue: Array<Record<string, number> | { raw: Record<string, unknown> } | Error>;
let clefCalls: Array<Record<string, unknown>>;
// 发给 Clef 的整包输入 (含 state)，用来核对没有把内部标记发出去。
let clefInputs: unknown[];
let dreamReply: (system: string, user: string) => unknown;
let vectorHits: Array<{ id: string; score: number; content: string }>;

const noul = (score: number) => ({ type: "noul", noul: score });

beforeEach(t => {
  const fixture = sqliteFixture(t as TestContext);
  sqlite = fixture.sqlite;
  clefQueue = [];
  clefCalls = [];
  clefInputs = [];
  vectorHits = [];
  dreamReply = () => { throw new Error("no dream model call expected"); };
  env = { DB: fixture.db, CHATBOX_API_KEY: "owner-key", ENABLE_DREAM: "true",
    DREAM_MODEL: "workers-ai/@cf/openai/gpt-oss-120b",
    AI: { async run(model: string, input: any) {
      if (model.includes("bge")) return { data: [[0.1, 0.2, 0.3]] };
      if (model === CLEF_MODEL) {
        clefCalls.push(input.questions ?? {});
        clefInputs.push(input);
        const next = clefQueue.shift();
        if (!next) throw new Error("unexpected Clef call");
        if (next instanceof Error) throw next;
        const answers = "raw" in next ? next.raw
          : Object.fromEntries(Object.entries(next).map(([key, value]) => [key, noul(value as number)]));
        return { model: "clef", answers,
          usage: { input_tokens: 300, output_tokens: 0 } };
      }
      const messages = input.messages as Array<{ role: string; content: string }>;
      return { response: dreamReply(messages[0].content, messages[messages.length - 1].content) };
    } },
    VECTORIZE: { async upsert() { return {}; }, async deleteByIds() { return {}; },
      async query() { return { matches: vectorHits.map(hit => ({ id: hit.id, score: hit.score,
        metadata: { namespace: "default", ref_id: hit.id, content: hit.content, type: "fact", status: "active" } })) }; } } };
  globalThis.fetch = async (url: any) => { throw new Error(`unexpected upstream call: ${url}`); };
});

const AT = "2026-09-01T00:00:00.000Z";
const OLD = "2025-01-01T00:00:00.000Z";
const AGENT_EXPLICIT = JSON.stringify({ creation_mode: "agent_explicit", recording_actor: "mcp:synthetic" });
const USER_EXPLICIT = JSON.stringify({ creation_mode: "user_explicit", recording_actor: "gateway" });
const DREAM_DERIVED = JSON.stringify({ creation_mode: "dream_derived" });
const row = (table: string, key: string) => sqlite.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(key) as any;
const snapshot = (memoryId: string) => JSON.stringify([row("memories", memoryId),
  sqlite.prepare("SELECT * FROM memory_lifecycle WHERE memory_id = ?").get(memoryId)]);
const count = (sql: string) => (sqlite.prepare(sql).get() as any).n as number;

type Shape = { type?: string; source?: string; provenance?: string | null; authored_by?: string | null; pinned?: number;
  status?: string; at?: string; fact_key?: string };
function memory(memoryId: string, content: string, shape: Shape = {}) {
  const at = shape.at ?? AT;
  sqlite.prepare(`INSERT INTO memories (id, namespace, type, content, importance, confidence, status, pinned, tags, source,
    source_message_ids, vector_id, created_at, updated_at, fact_key, version_status, provenance, authored_by)
    VALUES (?, 'default', ?, ?, 0.6, 0.8, ?, ?, '[]', ?, '[]', ?, ?, ?, ?, 'current', ?, ?)`)
    .run(memoryId, shape.type ?? "fact", content, shape.status ?? "active", shape.pinned ?? 0, shape.source ?? "dream",
      memoryId, at, at, shape.fact_key ?? null, shape.provenance ?? null, shape.authored_by ?? null);
  sqlite.prepare("INSERT INTO memory_lifecycle (memory_id, namespace, fact_key, seen_count) VALUES (?, 'default', ?, 0)")
    .run(memoryId, shape.fact_key ?? null);
}
function message(messageId: string, content: string, at = new Date().toISOString()) {
  sqlite.prepare(`INSERT INTO messages (id, conversation_id, namespace, role, content, source, created_at, seq)
    VALUES (?, 'c', 'default', 'user', ?, 'gateway:tester', ?, 0)`).run(messageId, content, at);
}
function candidate(candidateId: string, content: string, source = "dream_extract", validUntil: string | null = null,
  provenance: string | null = null) {
  const at = new Date().toISOString();
  sqlite.prepare(`INSERT INTO memory_candidates (id, namespace, type, content, fact_key, confidence, importance, tags,
    source_message_ids, source, status, target_memory_id, created_at, updated_at, valid_until, provenance)
    VALUES (?, 'default', 'fact', ?, NULL, 0.5, 0.6, '[]', '["m1"]', ?, 'pending', NULL, ?, ?, ?, ?)`)
    .run(candidateId, content, source, at, at, validUntil, provenance);
}
async function api(path: string, method = "GET", body = {}) {
  const response = await worker.fetch(new Request(`https://aelios.test${path}`, { method,
    headers: { authorization: "Bearer owner-key", "content-type": "application/json" },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}) }), env, { waitUntil() {} } as any);
  return { status: response.status, body: await response.json() as any };
}
async function mcp(name: string, args: any) {
  const response = await worker.fetch(new Request("https://aelios.test/mcp", { method: "POST",
    headers: { authorization: "Bearer owner-key", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }), env, { waitUntil() {} } as any);
  return (await response.json() as any).result;
}

// Every kind of hand-written memory, plus the look-alikes that are not.
const HAND_WRITTEN: Array<[string, Shape]> = [
  ["source mcp", { source: "mcp" }],
  ["source manual (memory page)", { source: "manual" }],
  ["source api", { source: "api" }],
  ["source remember_now", { source: "remember_now" }],
  ["signed", { authored_by: "阿声" }],
  ["agent_explicit", { provenance: AGENT_EXPLICIT }],
  ["user_explicit", { provenance: USER_EXPLICIT }]
];
const NOT_HAND_WRITTEN: Array<[string, Shape]> = [
  ["dream", { source: "dream" }],
  ["chatbox without provenance", { source: "chatbox" }],
  ["dream_derived", { source: "judge", provenance: DREAM_DERIVED }],
  ["empty signature", { source: "dream", authored_by: "" }],
  ["world fact via remember", { type: "world_fact", source: "mcp", provenance: AGENT_EXPLICIT }]
];

test("the SQL and TypeScript hand-written checks agree on every combination", () => {
  const types = ["fact", "note", "identity", "world_fact"];
  const sources = ["mcp", "manual", "api", "remember_now", "dream", "judge", "review", "chatbox", "import_chat"];
  const signatures = [null, "", "阿声"];
  const provenances = [null, AGENT_EXPLICIT, USER_EXPLICIT, DREAM_DERIVED, "null", "[]", "{}", '"agent_explicit"',
    JSON.stringify({ creation_mode: null })];
  let n = 0;
  for (const type of types) for (const source of sources) for (const authored_by of signatures) for (const provenance of provenances) {
    memory(`m${n++}`, "合成。", { type, source, authored_by, provenance });
  }
  const viaSql = new Set((sqlite.prepare(`SELECT id FROM memories WHERE ${handWrittenSql()}`).all() as any[]).map(r => r.id));
  const negated = new Set((sqlite.prepare(`SELECT id FROM memories m WHERE NOT ${handWrittenSql("m")}`).all() as any[]).map(r => r.id));
  const rows = sqlite.prepare("SELECT * FROM memories").all() as any[];
  assert.equal(rows.length, n);
  let handWritten = 0;
  for (const r of rows) {
    const expected = isHandWrittenMemory(r);
    if (expected) handWritten += 1;
    assert.equal(viaSql.has(r.id), expected, JSON.stringify(r));
    // Never NULL: NOT keeps every row on exactly one side.
    assert.equal(negated.has(r.id), !expected, JSON.stringify(r));
  }
  assert.ok(handWritten > 0 && handWritten < n);
  // The table refuses invalid JSON provenance (CHECK json_valid), so the SQL is checked on a free-standing row:
  // it must answer 0 without reaching json_type / json_extract.
  for (const provenance of ["not json", "{", "[1,"]) {
    const free = sqlite.prepare(`SELECT ${handWrittenSql("m")} AS hand FROM (SELECT 'fact' AS type, 'dream' AS source,
      NULL AS authored_by, ? AS provenance) m`).get(provenance) as any;
    assert.equal(free.hand, 0, provenance);
  }
  assert.throws(() => memory("invalid", "合成。", { provenance: "not json" }));
  for (const [label, shape] of HAND_WRITTEN) assert.equal(isHandWrittenMemory({ type: "fact", source: "dream", ...shape }), true, label);
  for (const [label, shape] of NOT_HAND_WRITTEN) assert.equal(isHandWrittenMemory({ type: "fact", ...shape }), false, label);
});

test("automatic tidying treats memory-page and api memories as hand-written, like remember", async () => {
  // Before: only the explicit-memory check ran here, so a memory created on the memory page could be rewritten by Dream.
  for (const [label, shape] of HAND_WRITTEN) {
    for (const op of ["update", "archive"] as const) {
      assert.equal(autoRewriteBlock({ status: "active", pinned: 0, type: "fact", source: "dream", ...shape }, op), "target_explicit", label);
    }
  }
  const [PAGE, CLIENT, PLAIN] = [1, 2, 3].map(n => `mem_${n.toString(16).padStart(32, "0")}`);
  message("m1", "小雨说合成的事都变了。");
  memory(PAGE, "小雨喜欢合成乌龙茶。", { source: "manual" });
  memory(CLIENT, "小雨每周三练合成琴。", { source: "api" });
  memory(PLAIN, "小雨养了一只合成猫。", { source: "dream" });
  await applyDreamV2(env, {
    namespace: "default", strategy: "upsert", dateLabel: "2026-09-30", messages: [], messageIds: ["m1"],
    digest: { title: "合成", summary: "合成", sections: [], memories_to_add: [], extracted: [],
      memories_to_update: [PAGE, CLIENT, PLAIN].map(target_id => ({ target_id, content: "合成改写。", source_message_ids: ["m1"] })),
      memories_to_delete: [PAGE, CLIENT].map(target_id => ({ target_id, source_message_ids: ["m1"], reason: "合成：过时" })) } as any,
    extracted: [], writeDailyDraft: false
  });
  const proposed = (target: string) => (sqlite.prepare("SELECT COUNT(*) AS n FROM memory_candidates WHERE target_memory_id = ?").get(target) as any).n;
  assert.equal(proposed(PAGE), 0);
  assert.equal(proposed(CLIENT), 0);
  assert.equal(proposed(PLAIN), 1);

  // The daytime pass sees them as protected too (it was the explicit-memory check alone before).
  sqlite.prepare(`INSERT INTO memory_events (id, namespace, event_type, payload_json, created_at)
    VALUES ('e1', 'default', 'recall_explain', ?, ?)`).run(JSON.stringify({ items: [PAGE, CLIENT, PLAIN]
      .map(memoryId => ({ id: memoryId, namespace: "default", kind: "memory" })) }), AT);
  const hits = await rollingRecallHits(env, "default", [{ id: "r1", role: "user", content: "合成。", created_at: AT }] as any);
  assert.deepEqual(hits.map(hit => [hit.id, hit.protected]), [[PAGE, true], [CLIENT, true], [PLAIN, false]]);
});

test("hand-written memories never expire from disuse, and those already expired are not hard-deleted", async () => {
  for (const [i, [label, shape]] of HAND_WRITTEN.entries()) memory(`hand${i}`, `合成手写（${label}）。`, { ...shape, at: OLD });
  for (const [i, [label, shape]] of NOT_HAND_WRITTEN.entries()) memory(`auto${i}`, `合成整理（${label}）。`, { ...shape, at: OLD });
  const { expired } = await expireOldMemories(env.DB, "default", AT);
  const ids = new Set(expired.map(entry => entry.id));
  for (const [i, [label]] of HAND_WRITTEN.entries()) {
    assert.equal(ids.has(`hand${i}`), false, label);
    assert.equal(row("memories", `hand${i}`).status, "active", label);
  }
  // Control: the same age still expires everything that is not hand-written (world facts included).
  for (const [i, [label]] of NOT_HAND_WRITTEN.entries()) assert.equal(ids.has(`auto${i}`), true, label);

  // Rows already marked expired before this change: hand-written ones stay; superseded and deleted ones go as before.
  memory("old-expired-hand", "合成旧手写。", { source: "manual", status: "expired", at: OLD });
  memory("old-expired-auto", "合成旧整理。", { source: "dream", status: "expired", at: OLD });
  memory("old-superseded-hand", "合成被替换的手写。", { source: "mcp", status: "superseded", at: OLD });
  memory("old-deleted-hand", "合成删掉的手写。", { source: "mcp", status: "deleted", at: OLD });
  const deletable = new Set((await listHardDeletableMemories(env.DB, "default", AT)).map(entry => entry.id));
  assert.equal(deletable.has("old-expired-hand"), false);
  assert.equal(deletable.has("old-expired-auto"), true);
  assert.equal(deletable.has("old-superseded-hand"), true);
  assert.equal(deletable.has("old-deleted-hand"), true);
});

test("the monthly review offers no hand-written memory and refuses an older proposal that touches one", async () => {
  memory("hand", "小雨周六上午去合成图书馆借书。", { source: "manual" });
  memory("signed", "周六上午，小雨会去合成图书馆借书。", { source: "dream", authored_by: "阿声" });
  memory("keep", "小雨周日下午上合成钢琴课。");
  memory("overlap", "每个周日下午，小雨去上合成钢琴课。");
  memory("world", "（2026-08-01 搜网）合成图书馆周一闭馆。", { type: "world_fact", source: "mcp", provenance: AGENT_EXPLICIT });
  let offered: string[] = [];
  dreamReply = (system, user) => {
    assert.match(system, /Review these current memories/);
    offered = (JSON.parse(user) as Array<{ id: string }>).map(entry => entry.id);
    return { proposals: [{ kind: "merge", ids: ["keep", "overlap"], reason: "同一件事。", content: "周日下午小雨上合成钢琴课。" }] };
  };
  await runMonthlyMemoryReview(env, "default", "2026-11", Date.now() + 300_000);
  assert.deepEqual(offered.sort(), ["keep", "overlap", "world"]);
  const proposal = sqlite.prepare("SELECT id FROM memory_candidates WHERE source = ?").get(DREAM_MONTHLY_REVIEW_SOURCE) as any;
  assert.ok(proposal);

  // The kept entry becomes hand-written after the proposal was made (a proposal left over from before this change
  // looks the same): approving would replace it with a "review" version and drop its hand-written standing.
  sqlite.prepare("UPDATE memories SET authored_by = '阿声' WHERE id = 'keep'").run();
  const before = snapshot("keep");
  const refused = await api(`/v1/candidates/${proposal.id}/approve`, "POST");
  assert.equal(refused.status, 409);
  assert.match(JSON.stringify(refused.body), /involves a hand-written memory\. Edit it on the memory page instead\./);
  assert.equal(snapshot("keep"), before);
  assert.equal(row("memories", "overlap").status, "active");
  assert.equal(row("memory_candidates", proposal.id).status, "pending");

  // The same holds when the entry that would be archived by the merge is the hand-written one.
  sqlite.prepare("UPDATE memories SET authored_by = NULL WHERE id = 'keep'").run();
  sqlite.prepare("UPDATE memories SET source = 'manual' WHERE id = 'overlap'").run();
  const overlapBefore = snapshot("overlap");
  const keepBefore = snapshot("keep");
  const refusedAgain = await api(`/v1/candidates/${proposal.id}/approve`, "POST");
  assert.equal(refusedAgain.status, 409);
  assert.match(JSON.stringify(refusedAgain.body), /hand-written memory/);
  assert.equal(snapshot("overlap"), overlapBefore);
  assert.equal(snapshot("keep"), keepBefore);
  assert.equal(row("memory_candidates", proposal.id).status, "pending");
});

test("automatic review that runs into a hand-written memory drops the proposal instead of storing a second copy", async () => {
  message("m1", "小雨说合成咖啡店改成晚上十点关门。");
  memory("hand", "合成咖啡店晚上九点关门。", { source: "manual" });
  vectorHits = [{ id: "hand", score: 0.95, content: "合成咖啡店晚上九点关门。" }];
  const before = snapshot("hand");
  const memories = () => count("SELECT COUNT(*) AS n FROM memories");

  // Clef: grounded and worth keeping, then "this would update the hand-written memory".
  candidate("update", "合成咖啡店改成晚上十点关门。");
  clefQueue.push({ grounded: 0.9, worth: 0.9 }, { same_0: 0.02, update_0: 0.98 });
  const first = await runCandidateJudge(env, "default");
  assert.equal(first.approved, 0);
  assert.equal(first.discarded, 1);
  // The update question is asked for a hand-written match (only to recognise it), never acted on.
  assert.ok("update_0" in clefCalls[1]);
  const dropped = row("memory_candidates", "update");
  assert.equal(dropped.status, "discarded");
  assert.equal(dropped.target_memory_id, "hand");
  assert.match(dropped.decision_note, /^judge\[clef\]: 这件事已经有一条手写记忆，自动整理不改手写记忆，也不另存一份，提议作废$/);
  assert.equal(snapshot("hand"), before);
  assert.equal(memories(), 1);

  // Undo is the only way back for a dropped proposal: it returns to review without writing anything.
  const undo = await api("/v1/candidates/update/undo", "POST");
  assert.equal(undo.status, 200);
  assert.equal(undo.body.data.status, "pending");
  assert.equal(undo.body.data.memory_id, null);
  const reopened = row("memory_candidates", "update");
  assert.equal(reopened.status, "pending");
  assert.equal(reopened.target_memory_id, null);
  assert.match(reopened.decision_note, /^undo: judge\[clef\]: 这件事已经有一条手写记忆/);
  assert.equal(memories(), 1);
  // The next nightly review leaves it alone (no Clef call, no second drop); undoing it again is refused.
  const callsBefore = clefCalls.length;
  const again = await runCandidateJudge(env, "default");
  assert.equal(again.judged + again.kept + again.failed, 0);
  assert.equal(clefCalls.length, callsBefore);
  assert.equal(row("memory_candidates", "update").status, "pending");
  assert.equal((await api("/v1/candidates/update/undo", "POST")).status, 409);
  // A person approving it is an explicit decision: stored next to the hand-written memory, which stays untouched.
  clefQueue.push({ same_0: 0.02 });
  const kept = await api("/v1/candidates/update/approve", "POST");
  assert.equal(kept.status, 200);
  assert.notEqual(kept.body.data.memory_id, "hand");
  assert.equal(kept.body.data.action, "created");
  assert.equal(memories(), 2);
  assert.equal(snapshot("hand"), before);

  // "Same fact" with a different validity window used to be stored next to the hand-written one.
  candidate("same-window", "合成咖啡店晚上九点关门。", "dream_extract", "2026-12-01");
  clefQueue.push({ grounded: 0.9, worth: 0.9 }, { same_0: 0.97, update_0: 0.02 });
  assert.equal((await runCandidateJudge(env, "default")).discarded, 1);
  assert.equal(row("memory_candidates", "same-window").status, "discarded");
  assert.equal(memories(), 2);

  // Unrelated, or Clef is unsure: kept as a new memory as before.
  candidate("other", "合成咖啡店周一店休。");
  clefQueue.push({ grounded: 0.9, worth: 0.9 }, { same_0: 0.5, update_0: 0.5 });
  assert.equal((await runCandidateJudge(env, "default")).approved, 1);
  assert.equal(row("memory_candidates", "other").status, "approved");
  assert.equal(memories(), 3);

  // Clef fails: the proposal waits for the next night.
  candidate("later", "合成咖啡店周二延长营业。");
  clefQueue.push({ grounded: 0.9, worth: 0.9 }, new Error("clef down"));
  assert.equal((await runCandidateJudge(env, "default")).failed, 1);
  assert.equal(row("memory_candidates", "later").status, "pending");
  assert.equal(snapshot("hand"), before);
});

test("approving by hand or through memory_review still stores a separate memory next to a hand-written one", async () => {
  message("m1", "小雨说合成面包店改到八点开门。");
  memory("hand", "合成面包店七点开门。", { source: "mcp", provenance: AGENT_EXPLICIT });
  vectorHits = [{ id: "hand", score: 0.95, content: "合成面包店七点开门。" }];
  const before = snapshot("hand");

  // Clef calls it the same fact (different validity window): automatic review would drop it, a person's approval does not.
  candidate("by-hand", "合成面包店七点开门。", "dream_add", "2026-12-01");
  clefQueue.push({ same_0: 0.97 });
  const approved = await api("/v1/candidates/by-hand/approve", "POST");
  assert.equal(approved.status, 200);
  assert.equal(approved.body.data.action, "created");
  assert.notEqual(approved.body.data.memory_id, "hand");
  assert.equal(row("memory_candidates", "by-hand").status, "approved");
  // An explicit approval never asks whether it updates the hand-written memory.
  assert.equal("update_0" in clefCalls[0], false);

  candidate("via-mcp", "合成面包店改到八点开门。", "dream_add");
  clefQueue.push({ same_0: 0.02 });
  const reviewed = await mcp("memory_review", { id: "via-mcp", decision: "approve" });
  const data = JSON.parse(reviewed.content[0].text).data;
  assert.equal(data.status, "approved");
  assert.ok(data.memory_id && data.memory_id !== "hand");
  assert.equal(snapshot("hand"), before);
  assert.equal(count("SELECT COUNT(*) AS n FROM memories"), 3);

  // remember still offers the nearby record first, and save_new still stores a separate memory when asked.
  const offered = JSON.parse((await mcp("remember", { content: "合成面包店九点开门。" })).content[0].text).data;
  assert.equal(offered.action, "needs_decision");
  const separate = JSON.parse((await mcp("remember", { content: "合成面包店九点开门。", save_new: true })).content[0].text).data;
  assert.notEqual(separate.id, "hand");
  assert.equal(snapshot("hand"), before);
  assert.equal(clefCalls.length, 2);
});

test("writeMemory reports a covered hand-written memory only for automatic review", async () => {
  message("m1", "合成证据。");
  memory("hand", "合成花店九点开门。", { source: "remember_now" });
  vectorHits = [{ id: "hand", score: 0.95, content: "合成花店九点开门。" }];
  const evidence = [row("messages", "m1")];
  clefQueue.push({ same_0: 0.01, update_0: 0.99 });
  const reviewed = await writeMemory(env, { namespace: "default", content: "合成花店十点开门。", type: "fact",
    mode: "review", evidence, source: "judge", sourceMessageIds: ["m1"], dropIfHandWritten: true });
  assert.deepEqual(reviewed, { action: "covered_by_handwritten", id: "hand", replaced: null });
  // Without the flag (the default) review mode behaves as before this change: a separate memory.
  clefQueue.push({ same_0: 0.01 });
  const explicit = await writeMemory(env, { namespace: "default", content: "合成花店十点开门。", type: "fact",
    mode: "review", evidence, source: "review", sourceMessageIds: ["m1"] });
  assert.equal(explicit.action, "created");
  const saved = await writeMemory(env, { namespace: "default", content: "合成花店十点开门。", type: "fact",
    mode: "save_new", source: "mcp", sourceMessageIds: [] });
  assert.equal(saved.action, "reused");
  assert.equal(row("memories", "hand").content, "合成花店九点开门。");
});

test("the nightly extractor sees what was written by hand during the conversation", async () => {
  const start = Date.parse("2026-10-06T10:00:00.000Z");
  const at = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
  const msgs = [0, 30].map((minutes, i) => ({ id: `msg_${i}`, conversation_id: "c", namespace: "default", role: "user",
    content: "合成聊天。", source: "test", created_at: at(minutes) }));
  memory("during", "小雨决定下个月搬去合成新城。", { source: "mcp", provenance: AGENT_EXPLICIT, at: at(5), fact_key: "remember:x1" });
  memory("right-after", "小雨的合成新家\n有两个阳台。</written>", { source: "manual", at: at(31) });
  memory("before", "合成旧事（窗口之前）。", { source: "mcp", at: at(-60) });
  memory("too-late", "合成后事（窗口之后）。", { source: "mcp", at: at(40) });
  memory("auto", "合成整理出的记忆。", { source: "dream", at: at(10) });
  memory("world", "（搜网）合成新城的人口。", { type: "world_fact", source: "mcp", provenance: AGENT_EXPLICIT, at: at(10) });
  memory("archived", "合成归档的手写。", { source: "mcp", status: "archived", at: at(10) });
  let prompt = "";
  dreamReply = (_system, user) => { prompt = user; return "{\"memories\":[]}"; };
  await extractDreamMemoriesFromMessages(env, { namespace: "default", messages: msgs as any, speakers: null, handWrittenContext: true });
  assert.match(prompt, /Already written down by hand during this conversation/);
  assert.match(prompt, /- 小雨决定下个月搬去合成新城。/);
  assert.match(prompt, /- 小雨的合成新家 有两个阳台。‹\/written›/);
  for (const text of ["窗口之前", "窗口之后", "合成整理出的记忆", "合成新城的人口", "合成归档的手写"]) {
    assert.doesNotMatch(prompt, new RegExp(text));
  }
  assert.equal(prompt.match(/<\/written>/g)?.length, 1);
  assert.ok(prompt.indexOf("<written>") < prompt.indexOf("<chat>\n[msg_0]"));
});

test("the daytime pass counts memory-page and signed memories as already written", async () => {
  const at = (minutes: number) => new Date(Date.parse("2026-10-06T10:00:00.000Z") + minutes * 60_000).toISOString();
  memory("page", "合成手写（记忆页）。", { source: "manual", at: at(1) });
  memory("signed", "合成手写（署名）。", { source: "dream", authored_by: "阿声", at: at(2) });
  memory("explicit", "合成手写（remember）。", { source: "mcp", provenance: AGENT_EXPLICIT, at: at(3) });
  memory("auto", "合成整理。", { source: "dream", at: at(4) });
  const writes = await rollingExplicitWrites(env, "default", [
    { id: "i1", role: "user", content: "合成。", created_at: at(0) },
    { id: "i2", role: "user", content: "合成。", created_at: at(5) }
  ] as any);
  assert.deepEqual(writes.map(write => write.id).sort(), ["explicit", "page", "signed"]);
});

test("a probed hand-written match keeps the plain same verdict; entries without the probe behave as before", async () => {
  message("m1", "合成证据。");
  const evidence = [row("messages", "m1")];
  const write = (content: string, validUntil: string | null = null) => writeMemory(env, { namespace: "default", content,
    type: "fact", mode: "review", evidence, source: "judge", sourceMessageIds: ["m1"], validUntil, dropIfHandWritten: true });
  memory("hand", "合成书店九点开门。", { source: "manual" });
  vectorHits = [{ id: "hand", score: 0.95, content: "合成书店九点开门。" }];
  // Same fact, update score in between: still "same", so the hand-written memory is reused (same window) ...
  clefQueue.push({ same_0: 0.95, update_0: 0.5 });
  assert.deepEqual(await write("书店合成，九点开门。"), { action: "reused", id: "hand", replaced: null });
  // ... and dropped with a different window, never stored beside it.
  clefQueue.push({ same_0: 0.95, update_0: 0.5 });
  assert.equal((await write("书店合成，九点开门。", "2026-12-01")).action, "covered_by_handwritten");
  // Not same, update past the update threshold: recognised as an update and dropped.
  clefQueue.push({ same_0: 0.1, update_0: 0.95 });
  assert.equal((await write("合成书店改十点开门。")).action, "covered_by_handwritten");
  // Not same, update in between: unrelated, kept as a new memory.
  clefQueue.push({ same_0: 0.5, update_0: 0.5 });
  assert.equal((await write("合成书店周一休息。")).action, "created");
  assert.equal(row("memories", "hand").content, "合成书店九点开门。");

  // An ordinary memory with the same scores: unchanged rule (same needs update <= 0.25), so this is a new memory.
  sqlite.prepare("UPDATE memories SET status = 'archived' WHERE id <> 'hand'").run();
  sqlite.prepare("UPDATE memories SET status = 'archived' WHERE id = 'hand'").run();
  memory("plain", "合成花园八点开门。");
  vectorHits = [{ id: "plain", score: 0.95, content: "合成花园八点开门。" }];
  clefQueue.push({ same_0: 0.95, update_0: 0.5 });
  assert.equal((await write("花园合成，八点开门。")).action, "created");
  assert.equal(row("memories", "plain").status, "active");
  // The probe flag is not sent to Clef, and only the probed entry is shown as updatable.
  assert.ok(clefInputs.length > 0);
  assert.ok(clefInputs.every(input => !JSON.stringify(input).includes("probe_update")));
});

test("several matches: a hand-written match wins over an ordinary update; otherwise the ordinary one is rewritten", async () => {
  message("m1", "小雨说合成泳池改成晚上九点关门。");
  const evidence = [row("messages", "m1")];
  const write = (content: string, validUntil: string | null = null) => writeMemory(env, { namespace: "default", content,
    type: "fact", mode: "review", evidence, source: "judge", sourceMessageIds: ["m1"], validUntil, dropIfHandWritten: true });
  memory("hand", "合成泳池晚上八点关门。", { source: "mcp" });
  memory("plain", "合成泳池晚上八点闭馆。");
  vectorHits = [{ id: "hand", score: 0.95, content: "合成泳池晚上八点关门。" }, { id: "plain", score: 0.93, content: "合成泳池晚上八点闭馆。" }];
  const hand = snapshot("hand");
  const plain = snapshot("plain");
  // Hand-written: same fact (other window); ordinary: update. Dropped; neither memory changes.
  clefQueue.push({ same_0: 0.95, update_0: 0.1, same_1: 0.1, update_1: 0.95 });
  assert.deepEqual(await write("合成泳池晚上八点关门。", "2026-12-01"), { action: "covered_by_handwritten", id: "hand", replaced: null });
  assert.equal(snapshot("hand"), hand);
  assert.equal(snapshot("plain"), plain);
  // Hand-written: unrelated; ordinary: update. The ordinary memory is rewritten as before.
  clefQueue.push({ same_0: 0.1, update_0: 0.1, same_1: 0.1, update_1: 0.95 });
  const result = await write("合成泳池改成晚上九点关门。");
  assert.equal(result.action, "replaced");
  assert.equal((result as any).replaced, "plain");
  assert.equal(row("memories", "plain").status, "superseded");
  assert.equal(snapshot("hand"), hand);
});

test("an unfamiliar Dream operation classified as an add that runs into a hand-written memory is dropped", async () => {
  message("m1", "小雨说合成影院周三半价。");
  memory("hand", "合成影院周三半价。", { source: "remember_now" });
  vectorHits = [{ id: "hand", score: 0.95, content: "合成影院周三半价。" }];
  const before = snapshot("hand");
  const op = JSON.stringify({ creation_mode: "dream_derived", recording_actor: "rolling_dream", attributed_actor: "user",
    evidence_relation: "paraphrase", completeness: "partial", inputs: ["message:m1"],
    proposed_operation: { reported_op: "note_discount" } });
  candidate("op-add", "合成影院每周三半价。", UNCLASSIFIED_DREAM_SOURCE, "2026-12-01", op);
  const choice = { type: "choice", choice: "add", confidence: 0.92,
    probabilities: { add: 0.92, update: 0.02, archive: 0.02, no_op: 0.02, uncertain: 0.02 } };
  clefQueue.push({ raw: { operation: choice, grounded: noul(0.9), archive: noul(0.1) } }, { same_0: 0.96, update_0: 0.1 });
  const result = await runCandidateJudge(env, "default");
  assert.equal(result.discarded, 1);
  assert.equal(result.approved, 0);
  const dropped = row("memory_candidates", "op-add");
  assert.equal(dropped.status, "discarded");
  assert.equal(dropped.target_memory_id, "hand");
  assert.match(dropped.decision_note, /^judge\[clef\]: 这件事已经有一条手写记忆/);
  assert.equal(snapshot("hand"), before);
  assert.equal(count("SELECT COUNT(*) AS n FROM memories"), 1);
});

test("reopened proposals take no slot in the nightly review, and undoing an explicit approval leaves the hand-written memory alone", async () => {
  message("m1", "小雨说合成超市改成早上七点开门。");
  memory("hand", "合成超市早上八点开门。", { source: "manual" });
  vectorHits = [{ id: "hand", score: 0.95, content: "合成超市早上八点开门。" }];
  const before = snapshot("hand");
  candidate("dropped", "合成超市改成早上七点开门。");
  clefQueue.push({ grounded: 0.9, worth: 0.9 }, { same_0: 0.02, update_0: 0.98 });
  await runCandidateJudge(env, "default");
  assert.equal((await api("/v1/candidates/dropped/undo", "POST")).body.data.status, "pending");

  // With room for one candidate, the reopened one is not taken: the other is judged, and nothing is counted as kept.
  candidate("fresh", "合成超市新开了面包区。");
  // The judge takes the lowest confidence first: the reopened proposal would be first in line if it were fetched.
  sqlite.prepare("UPDATE memory_candidates SET confidence = 0.9 WHERE id = 'fresh'").run();
  vectorHits = [];
  clefQueue.push({ grounded: 0.9, worth: 0.9 });
  const run = await runCandidateJudge(env, "default", { limit: 1 });
  assert.equal(run.approved, 1);
  assert.equal(run.kept, 0);
  assert.equal(row("memory_candidates", "fresh").status, "approved");
  assert.equal(row("memory_candidates", "dropped").status, "pending");

  // The assistant approves it through memory_review (explicit): stored separately; undoing that archives only the copy.
  vectorHits = [{ id: "hand", score: 0.95, content: "合成超市早上八点开门。" }];
  clefQueue.push({ same_0: 0.02 });
  const reviewed = JSON.parse((await mcp("memory_review", { id: "dropped", decision: "approve" })).content[0].text).data;
  assert.equal(reviewed.status, "approved");
  const copy = reviewed.memory_id;
  assert.notEqual(copy, "hand");
  const undo = await api("/v1/candidates/dropped/undo", "POST");
  assert.equal(undo.status, 200);
  assert.equal(row("memories", copy).status, "archived");
  assert.equal(snapshot("hand"), before);
});

test("the decision re-check extracts without the hand-written section; the nightly extractor keeps decisions", async () => {
  const at = new Date().toISOString();
  memory("during", "小雨决定改用合成编辑器。", { source: "mcp", provenance: AGENT_EXPLICIT, at });
  const msg = { id: "msg_0", conversation_id: "c", namespace: "default", role: "user", content: "我决定改用合成编辑器。",
    source: "test", created_at: at };
  let prompt = "";
  dreamReply = (_system, user) => { prompt = user; return "{\"memories\":[]}"; };
  await extractDecisionFallback(env, { namespace: "default", messages: [msg as any], candidates: [], deadlineAt: Date.now() + 60_000 });
  assert.match(prompt, /Re-check only whether this single message states an explicit user decision/);
  assert.doesNotMatch(prompt, /<written>|Already written down by hand/);
  assert.doesNotMatch(prompt, /小雨决定改用合成编辑器/);

  // The nightly extractor shows it, and says decisions are still to be output.
  await extractDreamMemoriesFromMessages(env, { namespace: "default", messages: [msg as any], speakers: null,
    handWrittenContext: true, decisionInstructions: "Decision instructions." });
  assert.match(prompt, /<written>\n- 小雨决定改用合成编辑器。/);
  assert.match(prompt, /still output those decision entries/);
});

test("with more than 20 hand-written memories in the window the extractor gets the newest 20, oldest first", async () => {
  const start = Date.parse("2026-10-06T10:00:00.000Z");
  const at = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
  for (let i = 0; i < 22; i += 1) memory(`hw${i}`, `合成手写第${i}条。`, { source: "manual", at: at(i + 1) });
  let prompt = "";
  dreamReply = (_system, user) => { prompt = user; return "{\"memories\":[]}"; };
  const msgs = [0, 30].map((minutes, i) => ({ id: `msg_${i}`, conversation_id: "c", namespace: "default", role: "user",
    content: "合成聊天。", source: "test", created_at: at(minutes) }));
  await extractDreamMemoriesFromMessages(env, { namespace: "default", messages: msgs as any, speakers: null, handWrittenContext: true });
  const listed = [...prompt.matchAll(/- 合成手写第(\d+)条。/g)].map(match => Number(match[1]));
  assert.deepEqual(listed, Array.from({ length: 20 }, (_, i) => i + 2));
});
