import { strict as assert } from "node:assert";
import { test, beforeEach, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { timingSafeEqual } from "node:crypto";
import worker from "../src/index";
import { ADMIN_HTML } from "../src/api/admin/ui";
import { invalidateSettingsCache } from "../src/gateway/config";
import { parseJudgeNote, runCandidateJudge } from "../src/memory/candidateJudge";
import { applyDreamV2 } from "../src/memory/dream/lifecyclePhase";
import { DREAM_MONTHLY_REVIEW_SOURCE } from "../src/memory/provenance";
import { writableTarget } from "../src/memory/rolling/episodes";
import { sqliteFixture } from "./support/sqlite";

// Hand-written memories are more accurate than what the nightly pass extracts, so automatic tidying never
// rewrites or archives them (nor pinned memories or decision records). Dream and the daytime rolling pass
// do not propose such changes, and the night review drops any old proposal of that kind instead of
// leaving it on the review page forever. Synthetic data only.
(crypto.subtle as any).timingSafeEqual = (a: Uint8Array, b: Uint8Array) => timingSafeEqual(a, b);
let sqlite: DatabaseSync;
let env: any;
let clefCalls: number;

beforeEach(t => {
  const fixture = sqliteFixture(t as TestContext);
  sqlite = fixture.sqlite;
  invalidateSettingsCache();
  clefCalls = 0;
  env = { DB: fixture.db, CHATBOX_API_KEY: "owner-key", MEMORY_MCP_API_KEY: "mcp-key", CLOUDFLARE_API_TOKEN: "cf-token",
    DREAM_MODEL: "workers-ai/@cf/openai/gpt-oss-120b",
    AI: { async run(model: string) {
      if (model.includes("bge")) return { data: [[0.1, 0.2, 0.3]] };
      if (model.includes("clef")) {
        clefCalls += 1;
        const answers = Object.fromEntries(["grounded", "worth", "archive"].map(id => [id, { type: "noul", noul: 0.9 }]));
        return { model: "clef", answers, usage: { input_tokens: 300, output_tokens: 0 } };
      }
      throw new Error(`no other model should be asked: ${model}`);
    } },
    VECTORIZE: { async upsert() { return {}; }, async deleteByIds() { return {}; }, async query() { return { matches: [] }; } } };
  globalThis.fetch = async (url: any) => { throw new Error(`unexpected upstream call: ${url}`); };
  env.GATEWAY_CONFIG = JSON.stringify({ version: 3, upstream: { address: "https://upstream.test/ai/v1" }, identities: [
    { slug: "tester", namespace: "default", keys: ["CHATBOX_API_KEY"], models: ["*"], userName: "小雨", assistantName: "阿声" }
  ] });
});

const AT = "2026-09-01T00:00:00.000Z";
const id = (n: number) => `mem_${n.toString(16).padStart(32, "0")}`;
const row = (table: string, key: string, column = "id") => sqlite.prepare(`SELECT * FROM ${table} WHERE ${column} = ?`).get(key) as any;

function message(messageId: string, content: string) {
  sqlite.prepare(`INSERT INTO messages (id, conversation_id, namespace, role, content, source, created_at, seq)
    VALUES (?, 'c', 'default', 'user', ?, 'gateway:tester', ?, 0)`).run(messageId, content, new Date().toISOString());
}

type MemoryShape = { source?: string; provenance?: string; authored_by?: string; pinned?: number; type?: string; fact_key?: string; status?: string };
function memory(memoryId: string, content: string, shape: MemoryShape = {}) {
  sqlite.prepare(`INSERT INTO memories (id, namespace, type, content, importance, confidence, status, pinned, tags, source,
    source_message_ids, vector_id, created_at, updated_at, fact_key, version_status, provenance, authored_by)
    VALUES (?, 'default', ?, ?, 0.6, 0.8, ?, ?, '[]', ?, '[]', ?, ?, ?, ?, 'current', ?, ?)`)
    .run(memoryId, shape.type ?? "fact", content, shape.status ?? "active", shape.pinned ?? 0, shape.source ?? "dream",
      memoryId, AT, AT, shape.fact_key ?? null, shape.provenance ?? null, shape.authored_by ?? null);
  sqlite.prepare("INSERT INTO memory_lifecycle (memory_id, namespace, fact_key, seen_count) VALUES (?, 'default', ?, 0)")
    .run(memoryId, shape.fact_key ?? null);
}

function candidate(candidateId: string, source: string, target: string | null, content = "合成提议内容。") {
  sqlite.prepare(`INSERT INTO memory_candidates (id, namespace, type, content, fact_key, confidence, importance, tags,
    source_message_ids, source, status, target_memory_id, created_at, updated_at)
    VALUES (?, 'default', 'fact', ?, NULL, 0.5, 0.6, '[]', '["m1"]', ?, 'pending', ?, ?, ?)`)
    .run(candidateId, content, source, target, AT, AT);
}

// Every way a memory counts as protected, plus one ordinary Dream memory that stays fair game.
const PROTECTED: Array<[string, MemoryShape]> = [
  ["source mcp", { source: "mcp" }],
  ["agent_explicit", { provenance: JSON.stringify({ creation_mode: "agent_explicit" }) }],
  ["user_explicit", { provenance: JSON.stringify({ creation_mode: "user_explicit" }) }],
  ["signed", { authored_by: "小雨" }],
  ["pinned", { pinned: 1 }],
  ["decision record", { type: "decision", fact_key: "decision:synthetic-plan" }]
];

async function dream(digest: { memories_to_update?: any[]; memories_to_delete?: any[] }) {
  return applyDreamV2(env, {
    namespace: "default", strategy: "upsert", dateLabel: "2026-09-30", messages: [], messageIds: ["m1"],
    digest: { title: "合成", summary: "合成", sections: [], memories_to_add: [], ...digest }, extracted: [], writeDailyDraft: false
  });
}

const pendingFor = (target: string) =>
  sqlite.prepare("SELECT source FROM memory_candidates WHERE target_memory_id = ? AND status = 'pending'").all(target).map((r: any) => r.source);

test("Dream proposes no update or removal for hand-written, pinned or decision memories; ordinary ones go to review as before", async () => {
  message("m1", "小雨说她换了一家合成咖啡店。");
  PROTECTED.forEach(([label, shape], i) => {
    memory(id(i + 1), `受保护记忆（${label}）`, shape);
    memory(id(i + 101), `受保护记忆（${label}，删除用）`, shape);
  });
  memory(id(900), "小雨常去旧的合成咖啡店。");
  memory(id(901), "小雨的旧咖啡店会员卡。");

  await dream({
    memories_to_update: [...PROTECTED.map((_, i) => id(i + 1)), id(900)].map(target_id =>
      ({ target_id, content: "小雨换了一家合成咖啡店。", source_message_ids: ["m1"] })),
    memories_to_delete: [...PROTECTED.map((_, i) => id(i + 101)), id(901)].map(target_id =>
      ({ target_id, source_message_ids: ["m1"], reason: "合成：已过期" }))
  });

  PROTECTED.forEach(([label], i) => {
    assert.deepEqual(pendingFor(id(i + 1)), [], `no update proposal for ${label}`);
    assert.deepEqual(pendingFor(id(i + 101)), [], `no removal proposal for ${label}`);
  });
  assert.deepEqual(pendingFor(id(900)), ["dream_update"]);
  assert.deepEqual(pendingFor(id(901)), ["dream_delete"]);

  // The daytime rolling pass picks its update targets through the same rule.
  for (let i = 0; i < PROTECTED.length; i += 1) assert.equal(await writableTarget(env.DB, "default", id(i + 1)), null, PROTECTED[i][0]);
  assert.equal((await writableTarget(env.DB, "default", id(900)))?.id, id(900));

  // The ordinary proposals are reviewed as usual.
  const result = await runCandidateJudge(env, "default");
  assert.deepEqual([result.approved, result.discarded, result.kept, result.failed], [2, 0, 0, 0]);
  assert.equal(clefCalls, 2);
  assert.equal(row("memories", id(900)).status, "superseded");
  assert.equal(row("memories", id(901)).status, "archived");
});

test("the night review drops old proposals aimed at protected, missing or archived memories, and never touches the memory", async () => {
  message("m1", "小雨说她换了一家合成咖啡店。");
  PROTECTED.forEach(([label, shape], i) => {
    memory(id(i + 1), `受保护记忆（${label}）`, shape);
  });
  memory(id(50), "小雨以前住在合成小区。", { status: "archived" });
  // Old proposals: an update and a removal for every protected kind, plus a missing and an archived target.
  PROTECTED.forEach((_, i) => {
    candidate(`up-${i}`, "dream_update", id(i + 1));
    candidate(`del-${i}`, "dream_delete", id(i + 1));
  });
  candidate("up-missing", "dream_update", id(49));
  candidate("del-missing", "dream_delete", id(49));
  candidate("up-archived", "dream_update", id(50));
  candidate("del-archived", "dream_delete", id(50));
  candidate("monthly", DREAM_MONTHLY_REVIEW_SOURCE, id(1));

  const memoriesBefore = JSON.stringify(sqlite.prepare("SELECT * FROM memories ORDER BY id").all());
  const lifecycleBefore = JSON.stringify(sqlite.prepare("SELECT * FROM memory_lifecycle ORDER BY memory_id").all());

  const result = await runCandidateJudge(env, "default");
  const dropped = PROTECTED.length * 2 + 4;
  assert.deepEqual([result.discarded, result.approved, result.kept, result.failed], [dropped, 0, 0, 0]);
  assert.equal(clefCalls, 0);

  // Only the proposals changed: every memory row is byte-for-byte what it was.
  assert.equal(JSON.stringify(sqlite.prepare("SELECT * FROM memories ORDER BY id").all()), memoriesBefore);
  assert.equal(JSON.stringify(sqlite.prepare("SELECT * FROM memory_lifecycle ORDER BY memory_id").all()), lifecycleBefore);

  const reasonOf = (candidateId: string) => {
    const settled = row("memory_candidates", candidateId);
    assert.equal(settled.status, "discarded", candidateId);
    const note = parseJudgeNote(settled.decision_note);
    assert.equal(note?.judgedBy, "clef", candidateId);
    return note?.reason;
  };
  for (const prefix of ["up", "del"]) {
    assert.match(reasonOf(`${prefix}-0`) ?? "", /手写/);
    assert.match(reasonOf(`${prefix}-1`) ?? "", /手写/);
    assert.match(reasonOf(`${prefix}-2`) ?? "", /手写/);
    assert.match(reasonOf(`${prefix}-3`) ?? "", /手写/);
    assert.match(reasonOf(`${prefix}-4`) ?? "", /置顶/);
    assert.match(reasonOf(`${prefix}-5`) ?? "", /决定记录/);
    assert.match(reasonOf(`${prefix}-missing`) ?? "", /不在了/);
    assert.match(reasonOf(`${prefix}-archived`) ?? "", /归档/);
  }

  // Monthly review proposals are never auto-reviewed; the page says so.
  assert.equal(row("memory_candidates", "monthly").status, "pending");
  assert.match(ADMIN_HTML, /candidate\.source === 'dream_monthly_review'[^>]*只能手动批准或丢弃/);
  assert.match(ADMIN_HTML, /approve or discard them by hand/);

  // The counts table follows the status change.
  const counts = Object.fromEntries((sqlite.prepare("SELECT status, source, row_count FROM memory_candidate_counts WHERE namespace = 'default'")
    .all() as any[]).filter(r => r.row_count > 0).map(r => [`${r.status}/${r.source}`, r.row_count]));
  assert.deepEqual(counts, {
    "discarded/dream_update": PROTECTED.length + 2,
    "discarded/dream_delete": PROTECTED.length + 2,
    [`pending/${DREAM_MONTHLY_REVIEW_SOURCE}`]: 1
  });

  // They show up among the week's automatic decisions with the reason, but undoing one would make
  // the automatic pass rewrite the memory after all, so that is refused and nothing moves.
  const response = await worker.fetch(new Request("https://aelios.test/v1/candidates/decisions?days=7&namespace=default", {
    headers: { authorization: "Bearer owner-key" } }), env, { waitUntil() {} } as any);
  const listed = (await response.json() as any).data.find((d: any) => d.id === "up-0");
  assert.equal(listed.judged_by, "clef");
  assert.match(listed.reason, /手写/);
  for (const candidateId of ["up-0", "del-3", "up-4", "del-5", "up-missing", "del-archived"]) {
    const undo = await worker.fetch(new Request(`https://aelios.test/v1/candidates/${candidateId}/undo?namespace=default`, {
      method: "POST", headers: { authorization: "Bearer owner-key", "content-type": "application/json" }, body: "{}" }),
    env, { waitUntil() {} } as any);
    assert.equal(undo.status, 409, candidateId);
    assert.equal(row("memory_candidates", candidateId).status, "discarded");
  }
  assert.equal(JSON.stringify(sqlite.prepare("SELECT * FROM memories ORDER BY id").all()), memoriesBefore);

  // A second night has nothing left to do.
  const again = await runCandidateJudge(env, "default");
  assert.equal(again.reason, "no_candidates");
});
