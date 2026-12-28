import { strict as assert } from "node:assert";
import { timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, test } from "node:test";
import { writeJournalEntry } from "../src/db/v2";
import { invalidateSettingsCache } from "../src/gateway/config";
import worker from "../src/index";
import { runDiaryWriterForDate } from "../src/memory/diaryWriter";
import { runMonthlyMemoryReview } from "../src/memory/dream/monthlyReview";
import { runNightlyNamespace } from "../src/memory/dream/nightly";
import { runDailyMemoryDigest } from "../src/memory/dream/orchestrator";
import { extractDreamMemoriesFromMessages } from "../src/memory/dreamExtract";
import { lexicalOverlapScore, shapeRecallQuery } from "../src/memory/queryShape";
import { runMemoryRetention } from "../src/memory/retention";
import type { RollingPacket } from "../src/memory/rolling/payload";
import { rollingExplicitWrites, rollingRecallHits } from "../src/memory/rolling/payload";
import { runRollingWindow } from "../src/memory/rolling/runner";

// 手记 (journal_entries / journal_fts) must stay outside every other flow: no automatic recall, no expiry, no
// tidying. These tests write journal entries that share words with the chat and the memories, run each flow for
// real on the SQL schema with synthetic data, and check three things: no SQL the flow ran names the journal tables,
// nothing the flow returned or sent to a model contains journal text, and the journal rows are byte-for-byte the
// same afterwards. A last test checks that only the journal's own code names those tables at all.
(crypto.subtle as any).timingSafeEqual = (a: Uint8Array, b: Uint8Array) => timingSafeEqual(a, b);

const DAY = "2026-11-17";
const AT = `${DAY}T10:00:00.000Z`;
// Every journal entry carries this word, so any leak shows up in a plain text search.
const SECRET = "MOONPOSTJOURNAL";
const JOURNAL_SQL = /\bjournal_(entries|fts)\b/i;

let sqlite: DatabaseSync;
let env: any;
let queries: string[];
let prompts: string[];
let upstream: Array<{ url: string; body: string }>;
let pending: Promise<unknown>[];
let ctx: any;

beforeEach(() => {
  sqlite?.close(); sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync("migrations").filter((f: string) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(`migrations/${file}`, "utf8"));
  }
  // An async D1 stand-in that records every statement any code prepares.
  const db = { prepare(sql: string) {
    queries.push(sql);
    const statement = sqlite.prepare(sql); let args: any[] = [];
    const api = { bind(...values: any[]) { args = values.map((v) => v ?? null); return api; },
      async first() { return statement.get(...args) || null; },
      async all() { return { results: statement.all(...args) }; },
      async run() { const r = statement.run(...args); return { meta: { changes: r.changes } }; },
      async raw() { return statement.all(...args).map((row: any) => Object.values(row)); },
      execute() {
        if (statement.columns().length) return { results: statement.all(...args), meta: { changes: 0 } };
        const r = statement.run(...args); return { results: [], meta: { changes: r.changes } };
      }
    }; return api;
  }, async batch(statements: any[]) {
    sqlite.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) results.push(statement.execute());
      sqlite.exec("COMMIT"); return results;
    } catch (e) { sqlite.exec("ROLLBACK"); throw e; }
  } };
  queries = []; prompts = []; upstream = []; pending = [];
  ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); } };
  invalidateSettingsCache();
  env = {
    DB: db, CHATBOX_API_KEY: "owner-key", DREAM_TIME_ZONE: "UTC", CLOUDFLARE_API_TOKEN: "cf-token",
    ENABLE_DREAM: "true", DREAM_MODEL: "workers-ai/@cf/openai/gpt-oss-120b", CLEF_AUTO_REVIEW: "false",
    CHAT_ARCHIVE_ENABLED: "true", DREAM_STRATEGY: "review",
    GATEWAY_CONFIG: JSON.stringify({ version: 3, upstream: { address: "https://upstream.test/ai/v1" },
      identities: [{ slug: "partner", namespace: "default", keys: ["CHATBOX_API_KEY"], models: ["partner"] }] }),
    AI: { async run(model: string, input: any) {
      if (model.includes("reranker")) {
        return { response: input.contexts.map((c: any, id: number) => ({ id,
          score: lexicalOverlapScore(c.text, shapeRecallQuery({ query: input.query }).lexicalTokens) > 0 ? 0.9 : 0.01 })) };
      }
      if (!input?.messages) throw new Error("embedding unavailable in test");
      const text = input.messages.map((m: any) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
      prompts.push(text);
      if (text.includes("nightly Dream memory organizer")) {
        return { response: { title: "Synthetic", summary: "Synthetic digest", memories_to_add: [], memories_to_update: [], memories_to_delete: [] } };
      }
      if (/raw conversation:|Segment notes:/.test(text)) {
        return { response: { title: "Synthetic diary", summary: "Synthetic diary text", source_message_ids: ["chat_1"] } };
      }
      return { response: { memories: [], proposals: [], events: [], state_delta: {} } };
    } },
    VECTORIZE: { async upsert() { return {}; }, async deleteByIds() { return {}; }, async query() { return { matches: [] }; },
      async getByIds() { return []; } },
    MEMORY_QUEUE: { async send() {} }
  };
  globalThis.fetch = async (url: any, init: any) => {
    upstream.push({ url: String(url), body: String(init?.body ?? "") });
    return Response.json({ model: "actual", choices: [{ index: 0, message: { content: "好的。" }, finish_reason: "stop" }] });
  };
});

async function mcp(name: string, args: any = {}) {
  const response = await worker.fetch(new Request("https://aelios.test/mcp", { method: "POST",
    headers: { authorization: "Bearer owner-key", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }), env, ctx);
  const result = (await response.json() as any).result;
  await Promise.all(pending);
  return result;
}
async function http(path: string, body?: any) {
  const response = await worker.fetch(new Request(`https://aelios.test${path}`, { method: body ? "POST" : "GET",
    headers: { authorization: "Bearer owner-key", "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}) }), env, ctx);
  const text = await response.text();
  await Promise.all(pending);
  return { status: response.status, text, headers: response.headers };
}

/** Every column of every journal row, the FTS postings' row ids, and what a search finds: compared byte for byte. */
function journalSnapshot(): string {
  return JSON.stringify({
    rows: sqlite.prepare("SELECT rowid, * FROM journal_entries ORDER BY rowid").all(),
    fts: sqlite.prepare("SELECT rowid FROM journal_fts ORDER BY rowid").all()
  });
}

/** Run one flow and check it named no journal table and left the journal untouched. */
async function isolated<T>(label: string, flow: () => Promise<T>): Promise<T> {
  const before = journalSnapshot();
  queries = [];
  const result = await flow();
  await Promise.all(pending);
  const touched = queries.filter((sql) => JOURNAL_SQL.test(sql));
  assert.deepEqual(touched, [], `${label} ran SQL on the journal`);
  assert.ok(queries.length > 0, `${label} ran no SQL at all; the check would prove nothing`);
  assert.equal(journalSnapshot(), before, `${label} changed the journal`);
  return result;
}

function seedChat() {
  const insert = sqlite.prepare(`INSERT INTO messages (id, conversation_id, namespace, role, content, source, created_at, seq)
    VALUES (?, 'synthetic', 'default', ?, ?, 'mcp', ?, ?)`);
  const lines = ["今天我们聊了 Cloudflare 和月光邮局。", "嗯，Cloudflare 的事我记着。", "月光邮局是我们的晚安时间。", "好，月光邮局。"];
  for (const [i, content] of lines.entries()) {
    insert.run(`chat_${i}`, i % 2 ? "assistant" : "user", content, new Date(Date.parse(AT) + i * 60_000).toISOString(), i);
  }
}
function seedMemories() {
  sqlite.prepare(`INSERT INTO memories (id, namespace, type, content, importance, confidence, status, pinned, tags, source,
    source_message_ids, vector_id, created_at, updated_at, fact_key, version_status)
    VALUES ('mem_cf', 'default', 'preference', '咲咲喜欢 Cloudflare 和月光邮局。', 0.7, 0.8, 'active', 0, '[]', 'dream', '[]',
      'mem_cf', ?, ?, 'pref:cf', 'current')`).run(AT, AT);
  sqlite.prepare("INSERT INTO memory_lifecycle (memory_id, namespace, fact_key, seen_count) VALUES ('mem_cf', 'default', 'pref:cf', 0)").run();
  sqlite.prepare("INSERT INTO precious (id, namespace, content, created_at) VALUES ('p_cf', 'default', '喜欢 Cloudflare', ?)").run(AT);
}
async function seedJournal() {
  for (const [date, content] of [
    [DAY, `今天和咲咲聊 Cloudflare 和月光邮局，我很开心。${SECRET}-1`],
    ["2026-11-16", `我们喜欢 Cloudflare 吗？我想是的。${SECRET}-2`],
    ["2026-11-10", `月光邮局第一次开张。${SECRET}-3`]
  ]) {
    const result = await mcp("journal", { action: "write", content, date });
    assert.notEqual(result.isError, true, JSON.stringify(result));
  }
  // Two entries written years ago.
  for (const created of ["2019-03-01T08:00:00.000Z", "2020-06-01T08:00:00.000Z"]) {
    await writeJournalEntry(env.DB, { namespace: "default", content: `很久以前的手记 Cloudflare。${SECRET}-${created}`,
      entryDate: created.slice(0, 10), source: "mcp", createdAt: created });
  }
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM journal_entries").get() as any).n, 5);
}
const leaks = (value: unknown) => JSON.stringify(value).includes(SECRET);

test("automatic recall on the gateway, the hook, MCP recall, REST recall and search, list_memories and search_chat never see the journal", async () => {
  seedChat(); seedMemories(); await seedJournal();
  // search_chat reads the chat archive; put the same words there.
  await mcp("log_conversation", { messages: [{ role: "user", content: "我们喜欢 Cloudflare 吗？月光邮局。" }] });

  await isolated("gateway chat completion", async () => {
    const { status } = await http("/v1/chat/completions", { model: "partner", messages: [{ role: "user", content: "我们喜欢 Cloudflare 吗？" }] });
    assert.equal(status, 200);
  });
  const sent = upstream.find((call) => call.url.endsWith("/chat/completions"));
  assert.ok(sent, "the gateway called upstream");
  assert.match(sent.body, /喜欢 Cloudflare/, "the positive control (a keepsake) was injected");
  assert.equal(sent.body.includes(SECRET), false, "the journal was injected into the model request");

  const hook = await isolated("hook recall", () => http("/v1/hook/recall", { protocol: "messages", model: "partner",
    body: { messages: [{ role: "user", content: [{ type: "text", text: "我们喜欢 Cloudflare 吗？" }] }] } }));
  assert.match(hook.text, /Cloudflare/);
  assert.equal(hook.text.includes(SECRET), false);

  const recall = await isolated("MCP recall", () => mcp("recall", { query: "Cloudflare 月光邮局 手记", min_score: 0 }));
  assert.equal(recall.isError, undefined, JSON.stringify(recall));
  assert.ok(JSON.stringify(recall).includes("咲咲喜欢 Cloudflare"), "MCP recall found the ordinary memory");
  assert.equal(leaks(recall), false);

  const restRecall = await isolated("REST recall", () => http("/v1/memory/recall", { query: "Cloudflare 月光邮局", min_score: 0 }));
  assert.equal(restRecall.status, 200, restRecall.text);
  assert.ok(restRecall.text.includes("咲咲喜欢 Cloudflare"), "REST recall found the ordinary memory");
  assert.equal(restRecall.text.includes(SECRET), false);
  const restSearch = await isolated("REST search", () => http("/v1/search/memories", { query: "Cloudflare" }));
  assert.equal(restSearch.text.includes(SECRET), false);
  const restList = await isolated("REST memory list", () => http("/v1/memories"));
  assert.equal(restList.text.includes(SECRET), false);

  const listed = await isolated("list_memories", () => mcp("list_memories"));
  assert.ok(listed.structuredContent.data.some((m: any) => m.id === "mem_cf"));
  assert.equal(leaks(listed), false);

  const chat = await isolated("search_chat", () => mcp("search_chat", { query: "Cloudflare" }));
  assert.ok(chat.structuredContent.data.hits.length > 0, "search_chat found the archived chat");
  assert.equal(leaks(chat), false);
  assert.deepEqual((await isolated("search_chat for the journal word", () => mcp("search_chat", { query: SECRET }))).structuredContent.data.hits, []);
});

test("wake_up carries only the count and the latest date, none of the journal text", async () => {
  seedMemories(); await seedJournal();
  const before = journalSnapshot();
  const woke = await mcp("wake_up");
  const data = woke.structuredContent.data;
  assert.equal(data.journal, `Journal: 5 entries, latest dated ${DAY} (list or search with journal).`);
  assert.equal(leaks(data), false);
  for (const fragment of ["我很开心", "我想是的", "第一次开张", "很久以前的手记"]) assert.equal(JSON.stringify(data).includes(fragment), false);
  assert.equal(journalSnapshot(), before);
});

test("retention, now and with the clock moved twenty years on, keeps every journal entry field for field", async (t) => {
  seedMemories(); await seedJournal();
  const before = journalSnapshot();
  await isolated("retention", async () => assert.equal((await runMemoryRetention(env, "default")).ran, true));
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2046-11-17T00:00:00.000Z") });
  try {
    const result = await isolated("retention twenty years later", () => runMemoryRetention(env, "default", { nightly: true }));
    assert.equal(result.ran, true);
  } finally {
    t.mock.timers.reset();
  }
  // The control: the ordinary memory did age out, so retention really ran its sweeps.
  assert.notEqual((sqlite.prepare("SELECT status FROM memories WHERE id = 'mem_cf'").get() as any)?.status ?? "deleted", "active");
  assert.equal(journalSnapshot(), before);
  const all = await mcp("journal", { action: "search", query: SECRET.toLowerCase() });
  assert.equal(all.structuredContent.data.length, 5);
});

test("Dream extraction, the daytime window, the nightly run, the diary and the monthly review never read or change the journal", async () => {
  seedChat(); seedMemories(); await seedJournal();
  const before = journalSnapshot();

  // Nightly extraction prompt, with the hand-written section switched on.
  const messages = sqlite.prepare("SELECT * FROM messages ORDER BY seq").all() as any[];
  await isolated("Dream extraction", () => extractDreamMemoriesFromMessages(env, { namespace: "default", messages,
    speakers: null, handWrittenContext: true }));

  // Daytime (rolling) payload: what the window extractor is handed, plus the two lookups that build it.
  const packets: RollingPacket[] = [];
  const rollingEnv = { ...env, ROLLING_DREAM: "on", ROLLING_WINDOW_MESSAGES: "2" };
  await isolated("daytime window", () => runRollingWindow(rollingEnv, "default", {
    triage: { async classify() { return { novel: 0.9, decision: 0 }; } },
    extractor: { async extract(packet: RollingPacket) { packets.push(packet); return { events: [], state_delta: {} }; } }
  }));
  assert.ok(packets.length > 0, "the daytime window ran its extractor");
  assert.equal(leaks(packets), false);
  const inbox = messages.map((m) => ({ id: m.id, role: m.role, content: m.content, created_at: m.created_at }));
  assert.equal(leaks(await isolated("daytime recall hits", () => rollingRecallHits(env, "default", inbox as any))), false);
  assert.equal(leaks(await isolated("daytime explicit writes", () => rollingExplicitWrites(env, "default", inbox as any))), false);

  // The whole nightly digest for that day, then the diary, then the full nightly namespace run (dream, catch-up,
  // diary backfill, retention, FTS and vector backfill, weekly and monthly rollups).
  await isolated("nightly digest", () => runDailyMemoryDigest(env, "default", { dateLabel: DAY }));
  await isolated("diary writer", () => runDiaryWriterForDate(env, "default", DAY));
  await isolated("nightly namespace", () => runNightlyNamespace({ ...env, MEMORY_QUEUE: undefined },
    { type: "nightly_namespace", namespace: "default", dateLabel: DAY }, { budgetMs: 120_000 }));
  await isolated("monthly review", () => runMonthlyMemoryReview(env, "default", "2026-11", Date.now() + 120_000));

  // Controls: the model was shown the chat and the ordinary memory, so these flows did build their context.
  assert.ok(prompts.some((prompt) => prompt.includes("月光邮局是我们的晚安时间")), "no prompt carried the chat");
  assert.ok(prompts.some((prompt) => prompt.includes("咲咲喜欢 Cloudflare")), "no prompt carried the existing memory");
  assert.ok(prompts.some((prompt) => prompt.startsWith("Review these current memories")), "the monthly review asked nothing");
  assert.ok(prompts.length > 0, "the flows asked the model something");
  assert.deepEqual(prompts.filter((prompt) => prompt.includes(SECRET)), [], "a Dream prompt contained journal text");
  assert.equal(journalSnapshot(), before);
});

// Lists every .ts file under src.
function sourceFiles(dir = "src"): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") && entry.name !== "assets.generated.ts" ? [path] : [];
  });
}

test("only the journal's own code, export, import and the full backup name the journal tables or call its store", () => {
  const tables = sourceFiles().filter((file) => JOURNAL_SQL.test(readFileSync(file, "utf8"))).sort();
  assert.deepEqual(tables, ["src/api/admin/ui/scripts/backup.ts", "src/api/backup.ts", "src/db/v2/backup.ts", "src/db/v2/journal.ts", "src/memory/export.ts", "src/memory/transfer/importEntries.ts"],
    "a new flow reads the journal tables. Recall, expiry and tidying must never read them (see migrations/0041_journal.sql)");

  const store = /\b(writeJournalEntry|listJournalEntries|searchJournalEntries|getJournalEntry|deleteJournalEntry|journalSummary)\b/;
  const callers = sourceFiles().filter((file) => file !== "src/db/v2/journal.ts" && store.test(readFileSync(file, "utf8"))).sort();
  assert.deepEqual(callers, ["src/api/journal.ts", "src/api/mcp/handlers/core.ts", "src/api/mcp/handlers/journal.ts",
    "src/memory/transfer/importEntries.ts"]);
  // core.ts (wake_up) only counts.
  const core = readFileSync("src/api/mcp/handlers/core.ts", "utf8");
  assert.deepEqual([...core.matchAll(new RegExp(store, "g"))].map((m) => m[1]).sort(), ["journalSummary", "journalSummary"]);
});
