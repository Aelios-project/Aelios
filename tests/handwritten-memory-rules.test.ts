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
import { DREAM_MONTHLY_REVIEW_SOURCE } from "../src/memory/provenance";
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
let clefQueue: Array<Record<string, number> | Error>;
let clefCalls: Array<Record<string, unknown>>;
let dreamReply: (system: string, user: string) => unknown;
let vectorHits: Array<{ id: string; score: number; content: string }>;

const noul = (score: number) => ({ type: "noul", noul: score });

beforeEach(t => {
  const fixture = sqliteFixture(t as TestContext);
  sqlite = fixture.sqlite;
  clefQueue = [];
  clefCalls = [];
  vectorHits = [];
  dreamReply = () => { throw new Error("no dream model call expected"); };
  env = { DB: fixture.db, CHATBOX_API_KEY: "owner-key", ENABLE_DREAM: "true",
    DREAM_MODEL: "workers-ai/@cf/openai/gpt-oss-120b",
    AI: { async run(model: string, input: any) {
      if (model.includes("bge")) return { data: [[0.1, 0.2, 0.3]] };
      if (model === CLEF_MODEL) {
        clefCalls.push(input.questions ?? {});
        const next = clefQueue.shift();
        if (!next) throw new Error("unexpected Clef call");
        if (next instanceof Error) throw next;
        return { model: "clef", answers: Object.fromEntries(Object.entries(next).map(([key, value]) => [key, noul(value)])),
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
function candidate(candidateId: string, content: string, source = "dream_extract", validUntil: string | null = null) {
  const at = new Date().toISOString();
  sqlite.prepare(`INSERT INTO memory_candidates (id, namespace, type, content, fact_key, confidence, importance, tags,
    source_message_ids, source, status, target_memory_id, created_at, updated_at, valid_until)
    VALUES (?, 'default', 'fact', ?, NULL, 0.5, 0.6, '[]', '["m1"]', ?, 'pending', NULL, ?, ?, ?)`)
    .run(candidateId, content, source, at, at, validUntil);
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
  assert.match(JSON.stringify(refused.body), /涉及手写记忆，请到记忆页手动改/);
  assert.equal(snapshot("keep"), before);
  assert.equal(row("memories", "overlap").status, "active");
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
  assert.equal(again.kept, 1);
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
  await extractDreamMemoriesFromMessages(env, { namespace: "default", messages: msgs as any, speakers: null });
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
