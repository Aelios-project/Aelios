import { strict as assert } from "node:assert";
import { test, beforeEach, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import worker from "../src/index";
import { invalidateSettingsCache, validateConfig } from "../src/gateway/config";
import { parseJudgeNote, runCandidateJudge } from "../src/memory/candidateJudge";
import { runNightlyDream } from "../src/memory/dream/nightly";
import { DREAM_MONTHLY_REVIEW_SOURCE } from "../src/memory/provenance";
import { sqliteFixture } from "./support/sqlite";

// Candidate review: clef decides overnight by default; with clef off the assistant can review over MCP.
// Every automatic decision can be undone from the review page.
(crypto.subtle as any).timingSafeEqual = (a: Uint8Array, b: Uint8Array) => timingSafeEqual(a, b);
let sqlite: DatabaseSync;
let env: any;
let calls: { url: string; body: any }[];
let clefAnswers: any[];

const danjiu = () => ({ slug: "danjiu", namespace: "default", keys: ["CHATBOX_API_KEY"], models: ["*fable*", "*opus*"],
  userName: "咲咲", assistantName: "旦九" });
function setConfig(identities: any[] = [danjiu()], address = "https://upstream.test/ai/v1") {
  env.GATEWAY_CONFIG = JSON.stringify({ version: 3, upstream: { address }, identities });
}

beforeEach(t => {
  const fixture = sqliteFixture(t as TestContext);
  sqlite = fixture.sqlite;
  invalidateSettingsCache();
  calls = []; clefAnswers = [];
  env = { DB: fixture.db, CHATBOX_API_KEY: "owner-key", MEMORY_MCP_API_KEY: "mcp-key", CLOUDFLARE_API_TOKEN: "cf-token",
    DREAM_MODEL: "workers-ai/@cf/openai/gpt-oss-120b",
    AI: { async run(model: string, input: any) {
      if (model.includes("bge")) return { data: [[0.1, 0.2, 0.3]] };
      if (model.includes("clef")) {
        calls.push({ url: `workers-ai:${model}`, body: input });
        const answers = Object.fromEntries(Object.entries(clefAnswers.shift()).map(([id, noul]) => [id, { type: "noul", noul }]));
        return { model: "clef", answers, usage: { input_tokens: 300, output_tokens: 0 } };
      }
      throw new Error(`no other model should be asked: ${model}`);
    } },
    VECTORIZE: { async upsert() { return {}; }, async deleteByIds() { return {}; }, async query() { return { matches: [] }; } } };
  // Nobody's chat model is asked to judge any more.
  globalThis.fetch = async (url: any) => { throw new Error(`unexpected upstream call: ${url}`); };
  setConfig();
});

const now = () => new Date().toISOString();
function message(id: string, role: string, content: string) {
  sqlite.prepare(`INSERT INTO messages (id, conversation_id, namespace, role, content, source, created_at, seq)
    VALUES (?, 'c', 'default', ?, ?, 'gateway:danjiu', ?, 0)`).run(id, role, content, now());
}
function candidate(id: string, content: string, extra: { source?: string; fact_key?: string; target?: string; created?: string } = {}) {
  sqlite.prepare(`INSERT INTO memory_candidates (id, namespace, type, content, fact_key, confidence, importance, tags,
    source_message_ids, source, status, target_memory_id, created_at, updated_at)
    VALUES (?, 'default', 'fact', ?, ?, 0.5, 0.6, '[]', '["m1"]', ?, 'pending', ?, ?, ?)`)
    .run(id, content, extra.fact_key ?? null, extra.source ?? "dream_add", extra.target ?? null, extra.created ?? now(), extra.created ?? now());
}
function memory(id: string, content: string, factKey: string | null = null, created = "2026-09-01T00:00:00.000Z") {
  sqlite.prepare(`INSERT INTO memories (id, namespace, type, content, importance, confidence, status, pinned, tags, source,
    source_message_ids, vector_id, created_at, updated_at, fact_key, version_status)
    VALUES (?, 'default', 'fact', ?, 0.6, 0.8, 'active', 0, '[]', 'dream', '[]', ?, ?, ?, ?, 'current')`)
    .run(id, content, `mem_${id}`, created, created, factKey);
  sqlite.prepare("INSERT INTO memory_lifecycle (memory_id, namespace, fact_key, seen_count) VALUES (?, 'default', ?, 0)").run(id, factKey);
}
const row = (table: string, id: string, key = "id") => sqlite.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`).get(id) as any;
const yes = (worth = 0.9) => ({ grounded: 0.9, worth });
const no = { grounded: 0.2, worth: 0.2 };
async function mcp(name: string, args: any) {
  const response = await worker.fetch(new Request("https://aelios.test/mcp", { method: "POST",
    headers: { authorization: "Bearer owner-key", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }), env, { waitUntil() {} } as any);
  return (await response.json() as any).result;
}
async function api(path: string, method = "GET", body = {}, key = "owner-key") {
  const response = await worker.fetch(new Request(`https://aelios.test${path}`, { method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}) }), env, { waitUntil() {} } as any);
  return { status: response.status, body: await response.json() as any };
}

test("decisions list and undo both ways", async () => {
  message("m1", "user", "我搬进自己装修的旧房子了。");
  memory("old", "咲咲住在出租屋。", "home");
  candidate("c-update", "咲咲搬进了自己装修的旧房子。", { source: "dream_update", fact_key: "home", created: "2026-09-30T10:00:00.000Z" });
  candidate("c-new", "咲咲喜欢杨枝甘露。", { created: "2026-09-30T11:00:00.000Z" });
  clefAnswers.push(no, yes());
  // c-new (created later) is judged first: discarded; c-update approved via supersede.
  await runCandidateJudge(env, "default");

  const updated = row("memory_candidates", "c-update");
  assert.equal(updated.status, "approved");
  const replacement = updated.target_memory_id;
  assert.equal(row("memories", "old").status, "superseded");

  const list = await api("/v1/candidates/decisions?days=7&namespace=default");
  assert.equal(list.status, 200);
  const byId = Object.fromEntries(list.body.data.map((d: any) => [d.id, d]));
  assert.equal(list.body.data.length, 2);
  assert.deepEqual([byId["c-update"].status, byId["c-update"].judged_by, byId["c-update"].undoable], ["approved", "clef", true]);
  assert.deepEqual([byId["c-new"].status, byId["c-new"].reason, byId["c-new"].undoable], ["discarded", "clef：有依据 20%，值得长期记 20%", true]);

  // Undo the remembered update: the new version is archived, the old one comes back.
  const undoUpdate = await api("/v1/candidates/c-update/undo?namespace=default", "POST");
  assert.equal(undoUpdate.status, 200);
  assert.equal(undoUpdate.body.data.status, "discarded");
  assert.equal(undoUpdate.body.data.restored_id, "old");
  assert.equal(row("memories", replacement).status, "archived");
  const restored = row("memories", "old");
  assert.equal(restored.status, "active");
  assert.equal(restored.version_status, "current");
  assert.equal(restored.superseded_by, null);
  assert.equal(row("memory_lifecycle", "old", "memory_id").superseded_by_id, null);

  // Undo the let-go: it gets remembered after all.
  const undoNew = await api("/v1/candidates/c-new/undo?namespace=default", "POST");
  assert.equal(undoNew.status, 200);
  assert.equal(undoNew.body.data.status, "approved");
  const remembered = row("memories", undoNew.body.data.memory_id);
  assert.equal(remembered.content, "咲咲喜欢杨枝甘露。");
  assert.equal(remembered.source, "review");

  // Undone decisions stay listed but cannot be undone twice.
  const again = await api("/v1/candidates/c-new/undo?namespace=default", "POST");
  assert.equal(again.status, 409);
  const after = await api("/v1/candidates/decisions?days=7&namespace=default");
  assert.ok(after.body.data.every((d: any) => d.undone && !d.undoable));
});

test("undo restores an archived memory and refuses what changed since", async () => {
  message("m1", "user", "我已经不喝越南咖啡了。");
  memory("coffee", "咲咲爱喝越南咸咖啡。");
  candidate("c-del", "咲咲爱喝越南咸咖啡。", { source: "dream_delete", target: "coffee", created: "2026-09-30T10:00:00.000Z" });
  clefAnswers.push({ archive: 0.9 });
  await runCandidateJudge(env, "default");
  assert.equal(row("memories", "coffee").status, "archived");

  const undo = await api("/v1/candidates/c-del/undo?namespace=default", "POST");
  assert.equal(undo.status, 200);
  assert.equal(row("memories", "coffee").status, "active");
  assert.equal(row("memory_candidates", "c-del").status, "discarded");

  // A remembered memory that was edited away afterwards is left alone.
  candidate("c-gone", "咲咲在学中级经济师。", { fact_key: "exam", created: "2026-09-30T10:00:00.000Z" });
  clefAnswers.push(yes());
  await runCandidateJudge(env, "default");
  const gone = row("memory_candidates", "c-gone");
  sqlite.prepare("UPDATE memories SET status = 'archived' WHERE id = ?").run(gone.target_memory_id);
  const refused = await api("/v1/candidates/c-gone/undo?namespace=default", "POST");
  assert.equal(refused.status, 409);

  // A remembered memory edited in place afterwards (same id, same created_at) is left alone,
  // so the later edit is not archived with it.
  candidate("c-edited", "咲咲在学中级经济师。", { fact_key: "exam-edited", created: "2026-09-30T10:00:00.000Z" });
  clefAnswers.push(yes());
  await runCandidateJudge(env, "default");
  const edited = row("memory_candidates", "c-edited");
  sqlite.prepare("UPDATE memories SET content = ?, updated_at = ? WHERE id = ?")
    .run("咲咲 11-07 考中级经济师。", new Date(Date.now() + 60_000).toISOString(), edited.target_memory_id);
  assert.equal((await api("/v1/candidates/c-edited/undo?namespace=default", "POST")).status, 409);
  assert.equal(row("memories", edited.target_memory_id).status, "active");

  // Flagged for review overnight (fresh updated_at, same content) is not an edit: undo still works.
  candidate("c-review", "咲咲在学人工智能训练师。", { fact_key: "ai-cert", created: "2026-09-30T10:00:00.000Z" });
  clefAnswers.push(yes());
  await runCandidateJudge(env, "default");
  const review = row("memory_candidates", "c-review");
  sqlite.prepare("UPDATE memories SET version_status = 'under_review', updated_at = ? WHERE id = ?")
    .run(new Date(Date.now() + 60_000).toISOString(), review.target_memory_id);
  assert.equal((await api("/v1/candidates/c-review/undo?namespace=default", "POST")).status, 200);
  assert.equal(row("memories", review.target_memory_id).status, "archived");

  // A signature added afterwards (same text) no longer blocks undo: the hand-authored guard is gone.
  candidate("c-hand", "咲咲在学营销师。", { fact_key: "cert", created: "2026-09-30T10:00:00.000Z" });
  clefAnswers.push(yes());
  await runCandidateJudge(env, "default");
  const hand = row("memory_candidates", "c-hand");
  sqlite.prepare("UPDATE memories SET authored_by = '咲咲' WHERE id = ?").run(hand.target_memory_id);
  assert.equal((await api("/v1/candidates/c-hand/undo?namespace=default", "POST")).status, 200);
  assert.equal(row("memories", hand.target_memory_id).status, "archived");

  // Undoing a declined archive needs the memory to still be there.
  candidate("c-del-gone", "咲咲住在出租屋。", { source: "dream_delete", target: "missing", created: "2026-09-30T10:00:00.000Z" });
  sqlite.prepare("UPDATE memory_candidates SET status = 'discarded', decision_note = 'judge[旦九]: 我想留着。' WHERE id = 'c-del-gone'").run();
  assert.equal((await api("/v1/candidates/c-del-gone/undo?namespace=default", "POST")).status, 409);

  // A remembered update whose old version was touched since is refused before anything moves.
  memory("city-old", "咲咲住在香港。", "city");
  candidate("c-city", "咲咲长期住在武汉。", { source: "dream_update", fact_key: "city", created: "2026-09-30T10:00:00.000Z" });
  clefAnswers.push(yes());
  await runCandidateJudge(env, "default");
  const city = row("memory_candidates", "c-city");
  assert.equal(row("memories", "city-old").status, "superseded");
  sqlite.prepare("UPDATE memories SET status = 'archived' WHERE id = 'city-old'").run();
  assert.equal((await api("/v1/candidates/c-city/undo?namespace=default", "POST")).status, 409);
  assert.equal(row("memories", city.target_memory_id).status, "active");

  // An archive is not undone once the fact has a newer current version.
  memory("pet-old", "咲咲养了一只猫。", "pet");
  candidate("c-pet", "咲咲养了一只猫。", { source: "dream_delete", target: "pet-old", created: "2026-09-30T10:00:00.000Z" });
  clefAnswers.push({ archive: 0.9 });
  await runCandidateJudge(env, "default");
  assert.equal(row("memories", "pet-old").status, "archived");
  memory("pet-new", "咲咲养了两只猫。", "pet");
  assert.equal((await api("/v1/candidates/c-pet/undo?namespace=default", "POST")).status, 409);
  assert.equal(row("memories", "pet-old").status, "archived");

  // Human decisions are not this endpoint's to reverse.
  candidate("c-human", "咲咲住在武汉。");
  sqlite.prepare("UPDATE memory_candidates SET status = 'discarded', decision_note = 'discarded' WHERE id = 'c-human'").run();
  assert.equal((await api("/v1/candidates/c-human/undo?namespace=default", "POST")).status, 409);
});

test("clef reviews every candidate by default, with no middle band left for people", async () => {
  message("m1", "user", "我搬进自己装修的旧房子了，不喝越南咖啡了。");
  memory("home-old", "咲咲住在出租屋。", "home");
  memory("coffee", "咲咲爱喝越南咸咖啡。");
  candidate("c-hi", "咲咲在学中级经济师。", { created: "2026-09-30T13:00:00.000Z" });
  candidate("c-lo", "咲咲今天说了你好。", { created: "2026-09-30T12:00:00.000Z" });
  candidate("c-up", "咲咲搬进了自己装修的旧房子。", { source: "dream_update", fact_key: "home", created: "2026-09-30T11:00:00.000Z" });
  candidate("c-del", "咲咲爱喝越南咸咖啡。", { source: "dream_delete", target: "coffee", created: "2026-09-30T10:00:00.000Z" });
  // Judged newest first; no middle band left for people.
  clefAnswers.push({ grounded: 0.94, worth: 0.85 }, { grounded: 0.95, worth: 0.06 }, { grounded: 0.9, worth: 0.8 }, { archive: 0.96 });

  const result = await runCandidateJudge(env, "default");
  assert.deepEqual([result.judgedBy, result.model], ["clef", "@cf/cloudflare/clef"]);
  assert.deepEqual([result.approved, result.discarded, result.kept, result.failed], [3, 1, 0, 0]);
  assert.ok(calls.every((call) => call.url === "workers-ai:@cf/cloudflare/clef"));

  const [hi, lo, up, del] = calls.map((call) => call.body);
  assert.equal(hi.model, "clef");
  assert.deepEqual(Object.keys(hi.questions), ["grounded", "worth"]);
  assert.equal(hi.state.speakers.user, "咲咲");
  assert.match(hi.state.transcript, /\[咲咲\] 我搬进自己装修的旧房子了/);
  assert.equal(up.state.old_memory, "咲咲住在出租屋。");
  assert.deepEqual(Object.keys(del.questions), ["archive"]);
  assert.equal(lo.state.candidate.content, "咲咲今天说了你好。");

  const remembered = row("memory_candidates", "c-hi");
  assert.equal(remembered.status, "approved");
  assert.equal(remembered.decision_note, "judge[clef]: clef：有依据 94%，值得长期记 85%");
  assert.equal(row("memory_candidates", "c-lo").status, "discarded");
  assert.equal(row("memories", "home-old").status, "superseded");
  assert.equal(row("memories", "coffee").status, "archived");

  const list = await api("/v1/candidates/decisions?days=7&namespace=default");
  assert.equal(list.body.auto_review, "clef");
  assert.equal(list.body.data.find((d: any) => d.id === "c-lo").judged_by, "clef");
  assert.equal((await api("/v1/candidates/c-lo/undo?namespace=default", "POST")).status, 200);
});

test("a failed clef call leaves the candidate for tomorrow", async () => {
  message("m1", "user", "我下周三去复查肾功能。");
  candidate("c-x", "咲咲下周三去复查肾功能。");
  clefAnswers.push({ grounded: 0.9 }); // worth missing
  const result = await runCandidateJudge(env, "default");
  assert.deepEqual([result.failed, result.judged], [1, 0]);
  assert.equal(row("memory_candidates", "c-x").status, "pending");
});

test("manual review preserves the signature and revisions; automated conflicts stay pending", async () => {
  memory("hand", "咲咲叫我老公。", "boundary:naming");
  sqlite.prepare("UPDATE memories SET authored_by = '旦九', response_tendency = '接住' WHERE id = 'hand'").run();
  message("m1", "user", "场内叫先生，平时叫老公。");

  candidate("c-review", "咲咲平时叫我老公，场内叫先生。", { fact_key: "boundary:naming" });
  const approved = await api("/v1/candidates/c-review/approve?namespace=default", "POST", { target_id: "hand" });
  assert.equal(approved.status, 200);
  const newId = approved.body.data.memory_id;
  const rewritten = row("memories", newId);
  assert.equal(row("memories", "hand").status, "superseded");
  assert.equal(rewritten.content, "咲咲平时叫我老公，场内叫先生。");
  assert.deepEqual([rewritten.authored_by, rewritten.response_tendency], ["旦九", "接住"]);

  // Even a high model score cannot silently supersede it: clef is not asked, and the proposal is
  // dropped with the reason rather than left pending forever.
  candidate("c-judge", "咲咲场内叫我先生，平时叫老公。", { source: "dream_update", fact_key: "boundary:naming" });
  clefAnswers.push({ grounded: 0.9, worth: 0.7 });
  const result = await runCandidateJudge(env, "default");
  assert.deepEqual([result.discarded, result.kept, result.approved], [1, 0, 0]);
  assert.equal(calls.length, 0);
  assert.equal(row("memories", newId).status, "active");
  assert.equal(row("memories", newId).content, "咲咲平时叫我老公，场内叫先生。");
  assert.equal(row("memory_candidates", "c-judge").status, "discarded");
  assert.match(parseJudgeNote(row("memory_candidates", "c-judge").decision_note)?.reason ?? "", /手写/);
});

test("an update up to 200 characters can be approved; a longer one is refused", async () => {
  // 2026-11-30: a ~140-character subscription line-up could not be approved at the old 120 limit.
  memory("plans", "咲咲用 Claude Pro。", "fact:plans");
  message("m1", "user", "我的订阅都换了。");
  const state = "咲咲的订阅现状：" + "Claude 暂留 Pro、不升 Max，GPT 和 Grok 月底停。".repeat(5);
  assert.ok([...state].length > 120 && [...state].length <= 200);
  candidate("c-long", state, { source: "dream_update", fact_key: "fact:plans", target: "plans" });
  const approved = await api("/v1/candidates/c-long/approve?namespace=default", "POST", { target_id: "plans" });
  assert.equal(approved.status, 200);
  assert.equal(row("memories", approved.body.data.memory_id).content, state);

  memory("plans-2", "咲咲用 Gemini Pro。", "fact:plans-2");
  candidate("c-too-long", "很".repeat(201), { source: "dream_update", fact_key: "fact:plans-2", target: "plans-2" });
  const refused = await api("/v1/candidates/c-too-long/approve?namespace=default", "POST", { target_id: "plans-2" });
  assert.notEqual(refused.status, 200);
  assert.equal(row("memories", "plans-2").status, "active");
});

test("switched off, clef leaves every candidate waiting; old judge settings are dropped quietly", async () => {
  env.CLEF_AUTO_REVIEW = "false";
  message("m1", "user", "我下周三去复查肾功能。");
  candidate("c-wait", "咲咲下周三去复查肾功能。");
  const result = await runCandidateJudge(env, "default");
  assert.deepEqual([result.ran, result.reason], [false, "clef_off"]);
  assert.equal(calls.length, 0);
  assert.equal(row("memory_candidates", "c-wait").status, "pending");
  assert.equal((await api("/v1/candidates/decisions?days=7&namespace=default")).body.auto_review, null);

  // Configs saved before the main-model judge was removed still load; the leftovers are dropped.
  const old = validateConfig({ version: 3, identities: [{ ...danjiu(), judgeModel: "deepseek/deepseek-v4-flash", judgeWithMainModel: false }],
    settings: { CANDIDATE_JUDGE_ENABLED: "false", JUDGE_MODEL: "deepseek/deepseek-v4-flash", JUDGE_APPROVE_MIN: "0.8", CLEF_AUTO_REVIEW: "false" } });
  assert.deepEqual(old.settings, { CLEF_AUTO_REVIEW: "false" });
  assert.equal("judgeModel" in old.identities[0], false);
  assert.equal("judgeWithMainModel" in old.identities[0], false);
});

test("a candidate with no conversation left to check is let go without asking clef", async () => {
  candidate("c-gone", "咲咲下周三去复查肾功能。"); // its message m1 is not there any more
  const result = await runCandidateJudge(env, "default");
  assert.deepEqual([result.judged, result.discarded], [1, 1]);
  assert.equal(calls.length, 0);
  assert.deepEqual(parseJudgeNote(row("memory_candidates", "c-gone").decision_note),
    { judgedBy: "clef", reason: "没有可核对的原始消息，无法确认是否有据", undone: false, undoable: true });
});

test("with clef off the assistant reviews its own candidates over MCP, and each decision can be undone", async () => {
  env.CLEF_AUTO_REVIEW = "off";
  message("m1", "user", "我搬进自己装修的旧房子了。");
  memory("home-old", "咲咲住在出租屋。", "home");
  candidate("c-up", "咲咲搬进了自己装修的旧房子。", { source: "dream_update", fact_key: "home", created: "2026-09-30T10:00:00.000Z" });
  candidate("c-hi", "咲咲今天说了你好。", { created: "2026-09-30T11:00:00.000Z" });
  candidate("c-full", "咲咲喜欢杨枝甘露。", { source: "zone_full", created: "2026-09-30T12:00:00.000Z" });

  const listed = await mcp("memory_candidates", { namespace: "default" });
  const items = listed.structuredContent.data;
  assert.equal(listed.structuredContent.pending, 2); // the zone_full one cannot be approved here
  const update = items.find((item: any) => item.id === "c-up");
  assert.deepEqual([update.action, update.old_memory], ["update", "咲咲住在出租屋。"]);
  assert.match(update.transcript, /\[咲咲\] 我搬进自己装修的旧房子了/);

  const approved = await mcp("memory_review", { id: "c-up", decision: "approve", reason: "她搬家了，我把住处改过来。" });
  assert.equal(approved.structuredContent.data.status, "approved");
  assert.equal(row("memories", "home-old").status, "superseded");
  assert.equal(row("memories", approved.structuredContent.data.memory_id).content, "咲咲搬进了自己装修的旧房子。");
  const dropped = await mcp("memory_review", { id: "c-hi", decision: "discard", reason: "只是打招呼。" });
  assert.equal(dropped.structuredContent.data.status, "discarded");

  // The person sees who decided and why, and can undo it like any automatic decision.
  const list = await api("/v1/candidates/decisions?days=7&namespace=default");
  const byId = Object.fromEntries(list.body.data.map((d: any) => [d.id, d]));
  assert.deepEqual([byId["c-up"].judged_by, byId["c-up"].reason], ["旦九", "她搬家了，我把住处改过来。"]);
  assert.deepEqual([byId["c-hi"].judged_by, byId["c-hi"].reason], ["旦九", "只是打招呼。"]);
  assert.equal((await api("/v1/candidates/c-up/undo?namespace=default", "POST")).status, 200);
  assert.equal(row("memories", "home-old").status, "active");

  // Nothing is decided twice, the zone cap holds, and nonsense is refused.
  assert.equal((await mcp("memory_review", { id: "c-hi", decision: "approve" })).isError, true);
  assert.equal((await mcp("memory_review", { id: "c-full", decision: "approve" })).isError, true);
  assert.equal((await mcp("memory_review", { id: "c-full", decision: "maybe" })).isError, true);
  assert.equal(row("memory_candidates", "c-full").status, "pending");
  assert.equal(calls.length, 0);
});

test("automatic approval supersedes an explicit target even without a fact key", async () => {
  message("m1", "user", "我搬进自己装修的旧房子了。");
  memory("target-old", "咲咲住在出租屋。");
  candidate("c-target", "咲咲搬进了自己装修的旧房子。", { source: "dream_update", target: "target-old" });
  clefAnswers.push(yes());

  await runCandidateJudge(env, "default");

  const approved = row("memory_candidates", "c-target");
  assert.equal(approved.status, "approved");
  assert.notEqual(approved.target_memory_id, "target-old");
  assert.equal(row("memories", "target-old").status, "superseded");
  assert.equal(row("memories", approved.target_memory_id).content, "咲咲搬进了自己装修的旧房子。");
  const current = sqlite.prepare("SELECT COUNT(*) AS n FROM memories WHERE namespace = 'default' AND status = 'active' AND version_status = 'current'").get() as any;
  assert.equal(current.n, 1);
});

test("a replayed Dream extraction does not re-enqueue an approved utterance, or sign it for the speaker", async () => {
  const { queueDreamExtractedMemories } = await import("../src/memory/dream/judgePhase");
  message("m1", "assistant", "I chose the small adapter.");
  message("m2", "user", "Why?");
  const batch = {
    namespace: "default",
    messageIds: ["m1", "m2"],
    memories: [
      {
        type: "decision",
        content: "The assistant chose the small adapter.",
        importance: 0.7,
        confidence: 0.8,
        tags: [],
        fact_key: "adapter",
        source_message_ids: ["m1"],
        attributed_role: "assistant" as const
      }
    ]
  };
  await Promise.all([queueDreamExtractedMemories(env, batch), queueDreamExtractedMemories(env, batch)]);
  clefAnswers.push(yes());
  assert.equal((await runCandidateJudge(env, "default")).approved, 1);
  await queueDreamExtractedMemories(env, batch);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM memory_candidates").get()?.n, 1);
  const record = sqlite.prepare("SELECT * FROM memories WHERE fact_key='adapter'").get();
  assert.ok(record);
  const origin = JSON.parse(String(record.provenance));
  assert.deepEqual(
    [
      origin.creation_mode,
      origin.attributed_actor,
      origin.recording_actor,
      origin.completeness,
      record.authored_by
    ],
    ["dream_derived", "assistant", "judge", "partial", null]
  );
  assert.deepEqual(JSON.parse(String(record.source_message_ids)), ["m1"]);
  assert.deepEqual(origin.inputs, ["message:m1"]);
  assert.deepEqual(origin.context_refs, ["message:m2"]);
});

test("an evidenced state change keeps a version link without cascading through it", async () => {
  const { dreamOrigin } = await import("../src/memory/provenance");
  const { invalidateKnownInputs } = await import("../src/db/v2/revocation");
  message("m1", "user", "现在明确叫小九。");
  memory("similar", "先前讨论称呼", "nickname");
  candidate("new-name", "现在明确叫小九。", { source: "dream_extract", target: "similar", fact_key: "nickname" });
  sqlite.prepare("UPDATE memory_candidates SET provenance=? WHERE id='new-name'").run(JSON.stringify(dreamOrigin(["m1"])));
  clefAnswers.push(yes(), { same_0: 0.02, update_0: 0.98 });
  assert.equal((await runCandidateJudge(env, "default")).approved, 1);
  const id = row("memory_candidates","new-name").target_memory_id;
  assert.deepEqual(JSON.parse(row("memories",id).provenance).inputs, ["message:m1"]);
  assert.equal(row("memory_lifecycle",id,"memory_id").supersedes_id, "similar");
  // Upgrade the same approval as it would have been written by the preview.
  sqlite.prepare("UPDATE memories SET provenance=json_insert(provenance,'$.inputs[#]','memory:similar') WHERE id=?").run(id);
  sqlite.exec(readFileSync("migrations/0026_review_evidence.sql","utf8"));
  assert.ok(await invalidateKnownInputs(env,{namespace:"default",id:"similar"},"memory"));
  assert.equal(row("memories",id).status,"active");
  assert.ok(await invalidateKnownInputs(env,{namespace:"default",id:"m1"},"message"));
  assert.equal(row("memories",id).status,"archived");
});

test("remember, candidate judge and the review endpoint reuse a fact across different wording and keys", async () => {
  const content = "小林工作日早上喝无糖豆浆。";
  const remembered = await mcp("remember", { content, fact_key: "breakfast-drink" });
  const id = JSON.parse(remembered.content[0].text).data.id;
  env.VECTORIZE.query = async () => ({ matches: [{ id: `mem_${id}`, score: 0.86,
    metadata: { ref_id: id, content, namespace: "default" } }] });

  message("m1", "user", "我上班日的早饭会喝一杯不加糖的豆浆。周末早上我喝甜豆浆。");
  candidate("extracted", "小林上班日早餐喝不加糖的豆浆。", { source: "dream_extract", fact_key: "weekday-soy" });
  clefAnswers.push(yes(), { same_0: 0.98, update_0: 0.02 });
  assert.equal((await runCandidateJudge(env, "default")).approved, 1);
  assert.equal(row("memory_candidates", "extracted").target_memory_id, id);

  candidate("night-review", "工作日上午，小林喝不加糖的豆浆。", { fact_key: "morning-soy" });
  clefAnswers.push({ same_0: 0.97 });
  const approved = await api("/v1/candidates/night-review/approve", "POST");
  assert.equal(approved.status, 200);
  assert.equal(approved.body.data.memory_id, id);
  assert.equal(approved.body.data.action, "reused");
  assert.equal((await api("/v1/candidates/night-review/approve", "POST")).body.data.memory_id, id);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM memories").get()?.n, 1);
  assert.equal(row("memories", id).injection_count, 0);
  assert.equal(row("memory_lifecycle", id, "memory_id").last_injected_at, null);

  candidate("weekend", "小林周末早上喝甜豆浆。", { source: "dream_extract", fact_key: "breakfast-drink" });
  clefAnswers.push(yes(), { same_0: 0.02, update_0: 0.02 });
  assert.equal((await runCandidateJudge(env, "default")).approved, 1);
  const other = row("memory_candidates", "weekend").target_memory_id;
  assert.notEqual(other, id);
  assert.equal(row("memories", id).status, "active");
  assert.equal(row("memories", other).status, "active");
});

test("remember offers nearby records before saving and serializes retries of a replacement", async () => {
  const content = "阿源周一在东馆练琴。";
  const remember = async (args: object) => JSON.parse((await mcp("remember", args)).content[0].text).data;
  const initial = { content, tags: ["练琴", "东馆"] };
  const [first, retry] = await Promise.all([remember(initial), remember(initial)]);
  assert.equal(first.id, retry.id);
  env.VECTORIZE.query = async () => ({ matches: [{ id: `mem_${first.id}`, score: 0.98,
    metadata: { ref_id: first.id, content, namespace: "default" } }] });
  const other = { content: "阿源周五在东馆练琴。" };
  const nomination = await remember(other);
  assert.equal(nomination.action, "needs_decision");
  assert.deepEqual(nomination.candidates.map((entry: { id: string }) => entry.id), [first.id]);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM memories").get()?.n, 1);
  const separate = await remember({ ...other, save_new: true });
  assert.notEqual(separate.id, first.id);
  const elsewhere = await remember({ ...initial, namespace: "other" });
  assert.notEqual(elsewhere.id, first.id);

  const change = { content: "阿源周一改在西馆练琴。", replaces: first.id };
  const [changed, replayed] = await Promise.all([remember(change), remember(change)]);
  assert.equal(changed.id, replayed.id);
  assert.deepEqual(JSON.parse(row("memories", changed.id).tags), initial.tags);
  assert.equal(row("memories", first.id).superseded_by, changed.id);
  const cleared = await remember({ content: "阿源周一在北馆练琴。", replaces: changed.id, tags: [] });
  assert.deepEqual(JSON.parse(row("memories", cleared.id).tags), []);
  assert.equal(row("memory_lifecycle", cleared.id, "memory_id").supersedes_id, changed.id);
  const historical = await remember(change);
  assert.equal(historical.id, changed.id);
  assert.equal(row("memories", cleared.id).status, "active");
});

test("nightly Dream proposes monthly merges and rewrites for an administrator to approve", async () => {
  memory("keep", "小林周六上午在开馆后到市图书馆借书。", "library");
  memory("overlap", "周六早上，只要开门，小林会去市图书馆借书。", "library-borrow");
  memory("trim", "小林在每个有课程安排的周日下午都会去学校上钢琴课。", "lesson");
  memory("changed", "阿源在每一个星期六都会去池塘边的绿道上骑自行车。", "cycling");
  sqlite.prepare("UPDATE memories SET tags=? WHERE id=?").run('["借书"]', "keep");
  sqlite.prepare("UPDATE memories SET tags=? WHERE id=?").run('["周末"]', "overlap");
  const merge = { kind: "merge", ids: ["keep", "overlap"], reason: "同一借书习惯，条件一致。", content: "周六上午开馆后，小林去市图书馆借书。" };
  const shorten = { kind: "shorten", ids: ["trim"], reason: "缩短重复措辞，保留有课的限定。", content: "有课的周日下午，小林去学校上钢琴课。" };
  const stale = { kind: "shorten", ids: ["changed"], reason: "精简星期六的表述。", content: "阿源每周六在池塘边的绿道骑车。" };
  const runAi = env.AI.run;
  let monthlyCalls = 0;
  env.AI.run = async (model: string, input: { messages: Array<{ content: string }> }) => {
    if (input.messages?.[0].content.startsWith("Review these current memories")) {
      monthlyCalls += 1;
      return { response: { proposals: [merge, shorten, stale] } };
    }
    return runAi(model, input);
  };
  const nightly = () => runNightlyDream(env, "default", "2026-11-29", Date.now() + 6 * 60_000);
  await nightly();
  await nightly();
  assert.equal(monthlyCalls, 1);
  const list = await api("/v1/candidates?scope=daily");
  const proposals = list.body.data.filter((item: { source: string }) => item.source === DREAM_MONTHLY_REVIEW_SOURCE);
  const [rewriteProposal, mergeProposal, staleProposal] = [shorten, merge, stale].map(plan =>
    proposals.find((item: { content: string }) => item.content === plan.content));
  assert.equal(proposals.length, 3);
  assert.equal(mergeProposal.provenance.monthly_review.reason, merge.reason);
  assert.deepEqual(mergeProposal.provenance.monthly_review.entries.map((item: { id: string }) => item.id), merge.ids);
  assert.equal(row("memories", "overlap").status, "active");
  assert.equal(row("memories", "trim").status, "active");

  const approve = (id: string, key?: string) => api(`/v1/candidates/${id}/approve`, "POST", {}, key);
  assert.equal((await mcp("memory_review", { id: mergeProposal.id, decision: "approve" })).isError, true);
  assert.equal((await approve(mergeProposal.id, "mcp-key")).status, 403);
  sqlite.prepare("UPDATE memories SET content=? WHERE id='changed'").run("阿源从星期六改到星期日骑车。");
  assert.equal((await approve(staleProposal.id)).status, 409);
  assert.equal(row("memory_candidates", staleProposal.id).status, "pending");
  assert.equal(row("memories", "changed").status, "active");
  const [applied, repeated] = await Promise.all([approve(mergeProposal.id), approve(mergeProposal.id)]);
  assert.equal(applied.status, 200);
  assert.equal(repeated.status, 200);
  const mergedId = applied.body.data.memory_id;
  assert.equal(repeated.body.data.memory_id, mergedId);
  assert.equal(row("memories", "keep").superseded_by, mergedId);
  assert.equal(row("memories", "overlap").status, "archived");
  assert.deepEqual(JSON.parse(row("memories", mergedId).tags), ["借书", "周末"]);

  const shortened = await approve(rewriteProposal.id);
  assert.equal(shortened.status, 200);
  const shortenedId = shortened.body.data.memory_id;
  assert.equal(row("memories", shortenedId).content, shorten.content);
  assert.equal(row("memories", "trim").superseded_by, shortenedId);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM memories WHERE status='active'").get()?.n, 3);
});
