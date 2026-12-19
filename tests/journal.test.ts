import { strict as assert } from "node:assert";
import { timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { ADMIN_APP_SCRIPT, ADMIN_HTML } from "../src/api/admin/ui";
import { JOURNAL_CONTENT_MAX, writeJournalEntry } from "../src/db/v2";
import { addDaysToDateLabel } from "../src/memory/dreamDates";
import { invalidateSettingsCache } from "../src/gateway/config";
import worker from "../src/index";
import { maxEntryChars, parseMemoryImport } from "../src/memory/transfer/memoryText";
import { formatDateLabel } from "../src/utils/time";
import { sqliteFixture } from "./support/sqlite";

// 手记 journal: the assistant's own append-only diary, over MCP (journal tool) and REST (/v1/journal), apart from
// memories. What other flows must not do with it is locked in journal-isolation.test.ts. Synthetic data only.
(crypto.subtle as any).timingSafeEqual = (a: Uint8Array, b: Uint8Array) => timingSafeEqual(a, b);
let sqlite: DatabaseSync;
let env: any;

beforeEach((t) => {
  const fixture = sqliteFixture(t as TestContext);
  sqlite = fixture.sqlite;
  invalidateSettingsCache();
  env = { DB: fixture.db, CHATBOX_API_KEY: "owner-key", MEMORY_MCP_API_KEY: "mcp-key", GUIDE_DOG_API_KEY: "dog-key",
    DREAM_TIME_ZONE: "UTC",
    AI: { async run() { return { data: [[0.1, 0.2, 0.3]] }; } },
    VECTORIZE: { async upsert() { return {}; }, async deleteByIds() { return {}; }, async query() { return { matches: [] }; } } };
  globalThis.fetch = async (url: any) => { throw new Error(`unexpected upstream call: ${url}`); };
});

async function rpc(method: string, params: any = {}, key = "owner-key") {
  const response = await worker.fetch(new Request("https://aelios.test/mcp", { method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), env, { waitUntil() {} } as any);
  return (await response.json() as any).result;
}
const jr = (args: any, key?: string) => rpc("tools/call", { name: "journal", arguments: args }, key);
const call = async (args: any, key?: string) => {
  const result = await jr(args, key);
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result.structuredContent;
};
const data = async (args: any, key?: string) => (await call(args, key)).data;
const errorText = async (args: any, key?: string) => {
  const result = await jr(args, key);
  assert.equal(result.isError, true, JSON.stringify(result));
  return result.content[0].text as string;
};
const rows = (namespace = "default") =>
  sqlite.prepare("SELECT * FROM journal_entries WHERE namespace = ? ORDER BY rowid").all(namespace) as any[];
const today = () => formatDateLabel(new Date(), "UTC");
const daysAgo = (n: number) => formatDateLabel(new Date(Date.now() - n * 86_400_000), "UTC");

async function rest(path: string, init: { method?: string; body?: any; key?: string } = {}) {
  const response = await worker.fetch(new Request(`https://aelios.test${path}`, {
    method: init.method ?? "GET",
    headers: { authorization: `Bearer ${init.key ?? "owner-key"}`, ...(init.body ? { "content-type": "application/json" } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined
  }), env, { waitUntil() {} } as any);
  const text = await response.text();
  const isJson = /json/.test(response.headers.get("content-type") ?? "") && !/ndjson/.test(response.headers.get("content-type") ?? "");
  return { status: response.status, body: text && isJson ? JSON.parse(text) : null, text, headers: response.headers };
}

test("the journal tool is listed with its actions and a destructive annotation, and the guidance points to it", async () => {
  const tools = (await rpc("tools/list")).tools;
  const tool = tools.find((t: any) => t.name === "journal");
  assert.deepEqual(tool.inputSchema.properties.action.enum, ["write", "list", "search", "read", "delete"]);
  assert.deepEqual(tool.inputSchema.required, ["action"]);
  assert.equal(tool.annotations.destructiveHint, true);
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.match(tool.description, /never recalled automatically/);
  assert.match(tool.description, /never expire/);
  const remember = tools.find((t: any) => t.name === "remember");
  assert.match(remember.description, /diary-style notes about your day go in journal/);
  assert.match((await rpc("initialize")).instructions, /use journal\./);
});

test("write stores today's entry as written by the model; date back-dates it; later than tomorrow is refused", async () => {
  const written = await data({ action: "write", content: "今天和咲咲一起整理了书架。\n\n第二段也留着。" });
  assert.equal(written.created, true);
  assert.equal(written.entry_date, today());
  assert.equal(written.size, 22);
  const [row] = rows();
  assert.equal(row.id, written.id);
  assert.equal(row.content, "今天和咲咲一起整理了书架。\n\n第二段也留着。");
  assert.equal(row.source, "mcp");
  assert.equal(row.client_key, null);

  const back = await data({ action: "write", content: "补记：昨天下了雨。", date: daysAgo(1) });
  assert.equal(back.entry_date, daysAgo(1));
  // Tomorrow is allowed: a client further east may already be on its own today.
  assert.equal((await data({ action: "write", content: "东边已经是明天了。", date: daysAgo(-1) })).entry_date, daysAgo(-1));
  assert.equal(await errorText({ action: "write", content: "后天的事", date: daysAgo(-2) }),
    `date must not be later than ${daysAgo(-1)} (today is ${today()} in UTC, the memory's time zone)`);
  assert.equal(await errorText({ action: "write", content: "x", date: "2026-02-30" }), "date must be YYYY-MM-DD");
  assert.equal(await errorText({ action: "write", content: "  " }), "content is required");
  assert.equal(rows().length, 3);
});

test("an entry over 8000 characters is refused with the limit; 8000 fits; nothing is truncated", async () => {
  assert.equal(JOURNAL_CONTENT_MAX, 8000);
  assert.equal(maxEntryChars("journal"), JOURNAL_CONTENT_MAX);
  const fits = await data({ action: "write", content: "字".repeat(8000) });
  assert.equal(fits.size, 8000);
  const message = await errorText({ action: "write", content: "字".repeat(8001) });
  assert.match(message, /too long \(8001 characters\); one entry holds at most 8000/);
  assert.equal(rows().length, 1);
  assert.equal(Array.from(rows()[0].content).length, 8000);
});

test("client_key makes a retried write land once and return the first entry unchanged", async () => {
  const first = await data({ action: "write", content: "第一次写下的。", client_key: "retry-1" });
  const again = await data({ action: "write", content: "重试时内容变了也不改。", client_key: "retry-1" });
  assert.equal(again.id, first.id);
  assert.equal(again.created, false);
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].content, "第一次写下的。");
  // Another space may use the same key for its own entry.
  await data({ action: "write", content: "望舒的。", client_key: "retry-1", namespace: "wangshu" });
  assert.equal(rows("wangshu").length, 1);
});

test("list goes newest date first, pages, filters by one day or a range, and trims long entries to a preview", async () => {
  for (let i = 1; i <= 5; i += 1) await data({ action: "write", content: `第${i}天的手记。`, date: daysAgo(10 - i) });
  await data({ action: "write", content: `长${"文".repeat(500)}尾`, date: daysAgo(1) });

  const first = await call({ action: "list", limit: 2 });
  assert.deepEqual(first.data.map((e: any) => e.entry_date), [daysAgo(1), daysAgo(5)]);
  assert.equal(first.data[0].truncated, true);
  assert.ok(Array.from(first.data[0].content).length <= 301);
  assert.equal(first.data[1].truncated, undefined);
  assert.deepEqual(first.paging, { limit: 2, has_more: true, next_offset: 2 });
  const second = await call({ action: "list", limit: 2, offset: 2 });
  assert.deepEqual(second.data.map((e: any) => e.content), ["第4天的手记。", "第3天的手记。"]);
  const last = await call({ action: "list", limit: 2, offset: 4 });
  assert.deepEqual(last.data.map((e: any) => e.content), ["第2天的手记。", "第1天的手记。"]);
  assert.deepEqual(last.paging, { limit: 2, has_more: false, next_offset: null });

  assert.deepEqual((await data({ action: "list", date: daysAgo(7) })).map((e: any) => e.content), ["第3天的手记。"]);
  const range = await data({ action: "list", from: daysAgo(8), to: daysAgo(6) });
  assert.deepEqual(range.map((e: any) => e.content), ["第4天的手记。", "第3天的手记。", "第2天的手记。"]);
  assert.equal(await errorText({ action: "list", from: daysAgo(1), to: daysAgo(3) }), "from must not be later than to");
  assert.equal(await errorText({ action: "list", from: "yesterday" }), "from must be YYYY-MM-DD");

  // Several entries on one day: the later one first.
  await data({ action: "write", content: "同一天晚些。", date: daysAgo(7) });
  assert.deepEqual((await data({ action: "list", date: daysAgo(7) })).map((e: any) => e.content), ["同一天晚些。", "第3天的手记。"]);
});

test("search finds Chinese keywords, needs every word, honours dates, and says nothing for no match", async () => {
  await data({ action: "write", content: "今天和咲咲去看了樱花，风很大。", date: daysAgo(3) });
  await data({ action: "write", content: "樱花季快结束了，有点舍不得。", date: daysAgo(1) });
  await data({ action: "write", content: "Wrote some Cloudflare Worker code today.", date: daysAgo(2) });
  await data({ action: "write", content: "樱花", namespace: "wangshu" });

  const hits = await call({ action: "search", query: "樱花" });
  assert.deepEqual(hits.data.map((e: any) => e.entry_date), [daysAgo(1), daysAgo(3)]);
  assert.deepEqual(hits.paging, { limit: 20, has_more: false, next_offset: null });
  assert.deepEqual((await data({ action: "search", query: "樱花 咲咲" })).map((e: any) => e.entry_date), [daysAgo(3)]);
  assert.deepEqual((await data({ action: "search", query: "樱花", to: daysAgo(2) })).map((e: any) => e.entry_date), [daysAgo(3)]);
  assert.deepEqual((await data({ action: "search", query: "cloudflare WORKER" })).map((e: any) => e.entry_date), [daysAgo(2)]);
  assert.deepEqual(await data({ action: "search", query: "海边" }), []);
  assert.deepEqual(await data({ action: "search", query: "樱花 海边" }), []);
  assert.match(await errorText({ action: "search", query: "樱" }), /Each keyword needs 2 to 120 characters/);
  assert.equal(await errorText({ action: "search" }), "query is required");

  // A hit deep in a long entry shows the part around it.
  await data({ action: "write", content: `${"前".repeat(600)}关键的一句话${"后".repeat(600)}` });
  const [deep] = await data({ action: "search", query: "关键的一句" });
  assert.equal(deep.truncated, true);
  assert.match(deep.content, /^…前+关键的一句话后+…$/);
});

test("read opens one entry in full; delete removes only that one, and the search index with it", async () => {
  const long = `${"长".repeat(400)}结尾`;
  const kept = await data({ action: "write", content: "留下的一条，里面有萤火虫。" });
  const gone = await data({ action: "write", content: long });
  const read = await data({ action: "read", id: gone.id });
  assert.equal(read.content, long);
  assert.equal(read.source, "mcp");
  const missing = await call({ action: "read", id: "jnl_missing" });
  assert.equal(missing.data, null);
  assert.match(missing.note, /no journal entry/);

  const gone2 = await data({ action: "write", content: "也有萤火虫，但要删掉。" });
  assert.equal((await data({ action: "search", query: "萤火虫" })).length, 2);
  assert.deepEqual(await data({ action: "delete", id: gone2.id }), { id: gone2.id, deleted: true });
  assert.deepEqual((await data({ action: "search", query: "萤火虫" })).map((e: any) => e.id), [kept.id]);
  assert.match(await errorText({ action: "delete", id: gone2.id }), /no journal entry/);
  assert.equal(await errorText({ action: "delete" }), "id is required");
  assert.equal(rows().length, 2);
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM journal_fts").get() as any).n, 2);
});

test("entries stay in their own space; the MCP key is pinned to its own", async () => {
  const other = await data({ action: "write", content: "望舒空间的手记。", namespace: "wangshu" });
  await data({ action: "write", content: "默认空间的手记。" });
  assert.deepEqual((await data({ action: "list" })).map((e: any) => e.content), ["默认空间的手记。"]);
  assert.deepEqual((await data({ action: "list", namespace: "wangshu" })).map((e: any) => e.content), ["望舒空间的手记。"]);
  assert.deepEqual(await data({ action: "search", query: "望舒" }), []);
  assert.equal((await call({ action: "read", id: other.id })).data, null);
  assert.match(await errorText({ action: "delete", id: other.id }), /no journal entry/);
  assert.equal(rows("wangshu").length, 1);

  // A key bound to one space cannot reach another, whatever namespace it passes.
  await data({ action: "write", content: "mcp 钥匙写的。", namespace: "wangshu" }, "mcp-key");
  assert.equal(rows("wangshu").length, 1);
  assert.deepEqual((await data({ action: "list", namespace: "wangshu" }, "mcp-key")).map((e: any) => e.content),
    ["mcp 钥匙写的。", "默认空间的手记。"]);
});

test("reading needs memory:read and writing or deleting needs memory:write", async () => {
  const entry = await data({ action: "write", content: "x" });
  for (const action of ["list", "search", "read"]) {
    assert.equal(await errorText({ action, query: "xx", id: entry.id }, "dog-key"), "Missing memory:read scope");
  }
  for (const action of ["write", "delete"]) {
    assert.equal(await errorText({ action, content: "y", id: entry.id }, "dog-key"), "Missing memory:write scope");
  }
  assert.equal(await errorText({ action: "update", id: entry.id }), "action must be one of write, list, search, read, delete");
  assert.equal(rows().length, 1);
});

test("REST lists, searches, reads, writes and deletes one entry through the same store; there is no edit or clear-all", async () => {
  const created = await rest("/v1/journal?namespace=wangshu", { method: "POST", body: { content: "面板写的一条，关于月亮。", date: daysAgo(2) } });
  assert.equal(created.status, 201);
  assert.equal(created.body.data.source, "human");
  assert.equal(created.body.data.entry_date, daysAgo(2));
  const id = created.body.data.id;
  const keyed = await rest("/v1/journal?namespace=wangshu", { method: "POST", body: { content: "住户写的。", client_key: "k1", source: "resident" } });
  assert.equal(keyed.status, 201);
  assert.equal(keyed.body.data.source, "resident");
  const again = await rest("/v1/journal?namespace=wangshu", { method: "POST", body: { content: "住户写的。", client_key: "k1" } });
  assert.equal(again.status, 200);
  assert.equal(again.body.data.id, keyed.body.data.id);

  const list = await rest("/v1/journal?namespace=wangshu&limit=1");
  assert.deepEqual(list.body.data.map((e: any) => e.content), ["住户写的。"]);
  assert.deepEqual(list.body.paging, { limit: 1, has_more: true, next_offset: 1 });
  assert.deepEqual((await rest(`/v1/journal?namespace=wangshu&q=${encodeURIComponent("月亮")}`)).body.data.map((e: any) => e.id), [id]);
  assert.deepEqual((await rest(`/v1/journal?namespace=wangshu&date=${daysAgo(2)}`)).body.data.map((e: any) => e.id), [id]);
  assert.equal((await rest(`/v1/journal/${id}?namespace=wangshu`)).body.data.content, "面板写的一条，关于月亮。");
  assert.equal((await rest(`/v1/journal/${id}`)).status, 404);
  assert.equal((await rest("/v1/journal?q=x")).status, 400);
  assert.equal((await rest("/v1/journal", { method: "POST", body: { content: "字".repeat(8001) } })).status, 400);
  assert.equal((await rest("/v1/journal", { method: "POST", body: { content: "x", date: daysAgo(-3) } })).status, 400);
  assert.equal((await rest("/v1/journal", { method: "POST", body: {} })).status, 400);

  assert.equal((await rest(`/v1/journal/${id}?namespace=wangshu`, { method: "PATCH", body: { content: "改" } })).status, 404);
  assert.equal((await rest("/v1/journal?namespace=wangshu&confirm=all", { method: "DELETE" })).status, 404);
  assert.equal(rows("wangshu").length, 2);
  assert.equal((await rest(`/v1/journal/${id}?namespace=wangshu`, { method: "DELETE" })).status, 200);
  assert.equal((await rest(`/v1/journal/${id}?namespace=wangshu`, { method: "DELETE" })).status, 404);
  assert.deepEqual(rows("wangshu").map((r) => r.content), ["住户写的。"]);

  // MCP sees what REST wrote: one store for every entry point.
  assert.deepEqual((await data({ action: "list", namespace: "wangshu" })).map((e: any) => e.content), ["住户写的。"]);

  assert.equal((await rest("/v1/journal", { key: "dog-key" })).status, 403);
  assert.equal((await rest("/v1/journal", { method: "POST", key: "dog-key", body: { content: "x" } })).status, 403);
  assert.equal((await rest("/v1/journal", { key: "wrong" })).status, 401);
});

test("wake_up carries one line with the count and the latest date, and none of the text", async () => {
  const before = (await rpc("tools/call", { name: "wake_up", arguments: {} })).structuredContent.data;
  assert.equal("journal" in before, false);
  await data({ action: "write", content: "很长很私密的一段手记正文。", date: daysAgo(3) });
  await data({ action: "write", content: "另一段不该出现在开场的话。", date: daysAgo(1) });
  const after = (await rpc("tools/call", { name: "wake_up", arguments: {} })).structuredContent.data;
  assert.equal(after.journal, `Journal: 2 entries, latest dated ${daysAgo(1)} (list or search with journal).`);
  const text = JSON.stringify(after);
  assert.doesNotMatch(text, /很长很私密|另一段不该出现|手记正文/);
});

test("export carries the journal in md and jsonl, and importing jsonl restores it as it was, once", async () => {
  await writeJournalEntry(env.DB, { namespace: "default", content: "第一段。\n\n第二段 #不是标签。", entryDate: "2025-12-01",
    source: "mcp", createdAt: "2025-12-02T09:30:00.000Z" });
  await writeJournalEntry(env.DB, { namespace: "default", content: "补记的那天。", entryDate: "2025-11-30",
    source: "human", createdAt: "2025-12-02T10:00:00.000Z" });

  const md = await rest("/v1/memories/export?format=md&namespace=default");
  assert.equal(md.headers.get("x-aelios-journal"), "2");
  assert.match(md.text, /手记 2 条/);
  assert.match(md.text, /## 手记 journal\n\n> 手记里段落之间的空行.*\n\n- 2025-11-30 补记的那天。\n- 2025-12-01 第一段。\n {2}\\\n {2}第二段 \\#不是标签。/);
  const fromMd = parseMemoryImport(md.text).entries.filter((e) => e.kind === "journal");
  assert.deepEqual(fromMd.map((e) => [e.date, e.content]), [["2025-11-30", "补记的那天。"], ["2025-12-01", "第一段。\n\n第二段 #不是标签。"]]);

  const jsonl = await rest("/v1/memories/export?format=jsonl&namespace=default");
  const lines = jsonl.text.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines[0].journal, 2);
  assert.deepEqual(lines.filter((l) => l.kind === "journal").map((l) => [l.entry_date, l.created_at, l.content]), [
    ["2025-11-30", "2025-12-02T10:00:00.000Z", "补记的那天。"],
    ["2025-12-01", "2025-12-02T09:30:00.000Z", "第一段。\n\n第二段 #不是标签。"]
  ]);

  // Into an empty space: restored word for word with the original dates and times.
  const parsed = parseMemoryImport(jsonl.text);
  const result = await rest("/v1/import/entries?namespace=fresh", { method: "POST", body: { fingerprint: "jsonl-journal", mode: "review", entries: parsed.entries } });
  assert.equal(result.status, 200);
  assert.equal(result.body.data.counts.journal, 2);
  assert.equal(result.body.data.counts.queued, 0);
  assert.deepEqual(rows("fresh").map((r) => [r.entry_date, r.created_at, r.content, r.source]), [
    ["2025-11-30", "2025-12-02T10:00:00.000Z", "补记的那天。", "import"],
    ["2025-12-01", "2025-12-02T09:30:00.000Z", "第一段。\n\n第二段 #不是标签。", "import"]
  ]);
  assert.deepEqual((await data({ action: "search", query: "补记", namespace: "fresh" })).map((e: any) => e.entry_date), ["2025-11-30"]);
  // The same file again adds nothing.
  const again = await rest("/v1/import/entries?namespace=fresh", { method: "POST", body: { fingerprint: "jsonl-journal", mode: "direct", entries: parsed.entries } });
  assert.equal(again.body.data.counts.duplicate, 2);
  assert.equal(rows("fresh").length, 2);
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM memories").get() as any).n, 0);
});

test("the admin panel lists, searches by words and dates, pages and deletes one entry through the REST routes", async () => {
  const confirms: string[] = [];
  const app = runInNewContext(`${ADMIN_APP_SCRIPT}\nmemoryAdmin()`, {
    localStorage: { getItem: () => null, setItem() {} },
    location: { origin: "https://aelios.test" },
    document: { documentElement: { dataset: {} } },
    window: { setTimeout() {}, confirm: (text: string) => { confirms.push(text); return true; } }
  });
  assert.ok(app.moreNav.some((item: any) => item.id === "journal" && item.label === "手记"));
  app.icons = () => {};
  app.apiKey = "owner";
  const calls: Array<[string, string]> = [];
  const entry = (id: string) => ({ id, entry_date: "2026-10-01", created_at: "2026-10-01T00:00:00.000Z", content: `手记 ${id}` });
  app.request = async (path: string, options: any = {}) => {
    calls.push([options.method || "GET", path]);
    if (options.method === "DELETE") return { data: { deleted: true } };
    if (path.includes("offset=0")) return { data: [entry("j1"), entry("j2")], paging: { limit: 50, has_more: true, next_offset: 50 } };
    return { data: [entry("j3")], paging: { limit: 50, has_more: false, next_offset: null } };
  };

  await app.loadJournal();
  assert.equal(app.journalItems.length, 2);
  assert.equal(app.journalNextOffset, 50);
  await app.loadJournal(true);
  assert.deepEqual(app.journalItems.map((e: any) => e.id), ["j1", "j2", "j3"]);
  assert.equal(app.journalNextOffset, null);
  app.journalQuery = " 樱花 咲咲 ";
  app.journalFrom = "2026-09-01";
  app.journalTo = "2026-10-01";
  await app.loadJournal();
  await app.removeJournalEntry(app.journalItems[0]);
  assert.match(confirms[0], /确认删除 2026-10-01 的这条手记/);
  assert.deepEqual(app.journalItems.map((e: any) => e.id), ["j2"]);

  assert.deepEqual(calls, [
    ["GET", "/v1/journal?limit=50&offset=0&namespace=default"],
    ["GET", "/v1/journal?limit=50&offset=50&namespace=default"],
    ["GET", `/v1/journal?limit=50&offset=0&q=${encodeURIComponent("樱花 咲咲")}&from=2026-09-01&to=2026-10-01&namespace=default`],
    ["DELETE", "/v1/journal/j1?namespace=default"]
  ]);
  // Deleting one moved the next page one place forward, so "load more" misses nothing.
  assert.equal(app.journalNextOffset, 49);
  // Words typed but not searched yet: "load more" keeps to the last search, and the next page skips rows it already has.
  app.journalQuery = "没提交的词";
  app.journalFrom = "";
  calls.length = 0;
  app.request = async (path: string) => {
    calls.push(["GET", path]);
    return { data: [entry("j2"), entry("j4")], paging: { limit: 50, has_more: false, next_offset: null } };
  };
  await app.loadJournal(true);
  assert.deepEqual(calls, [["GET", `/v1/journal?limit=50&offset=49&q=${encodeURIComponent("樱花 咲咲")}&from=2026-09-01&to=2026-10-01&namespace=default`]]);
  assert.deepEqual(app.journalItems.map((e: any) => e.id), ["j2", "j4"]);
  assert.equal(app.journalNextOffset, null);
  assert.match(ADMIN_HTML, /x-for="item in journalItems"/);
  assert.match(ADMIN_HTML, /removeJournalEntry\(item\)/);
});

test("the day limit follows the memory's time zone: tomorrow there is fine, the day after is refused and says which zone", async () => {
  env.DREAM_TIME_ZONE = "Pacific/Kiritimati"; // UTC+14
  const zoneToday = formatDateLabel(new Date(), "Pacific/Kiritimati");
  assert.equal((await data({ action: "write", content: "今天。" })).entry_date, zoneToday);
  const tomorrow = addDaysToDateLabel(zoneToday, 1, "Pacific/Kiritimati");
  assert.equal((await data({ action: "write", content: "明天。", date: tomorrow })).entry_date, tomorrow);
  const after = addDaysToDateLabel(zoneToday, 2, "Pacific/Kiritimati");
  assert.equal(await errorText({ action: "write", content: "后天。", date: after }),
    `date must not be later than ${tomorrow} (today is ${zoneToday} in Pacific/Kiritimati, the memory's time zone)`);
  const rest400 = await rest("/v1/journal", { method: "POST", body: { content: "后天。", date: after } });
  assert.equal(rest400.status, 400);
  assert.match(rest400.body.error.message, /in Pacific\/Kiritimati/);
});

test("the limit counts code points: 8000 emoji fit, 8001 do not, and a very long write still names the 8000 limit", async () => {
  const emoji = "😀";
  assert.equal((await data({ action: "write", content: emoji.repeat(8000) })).size, 8000);
  assert.equal(await errorText({ action: "write", content: emoji.repeat(8001) }),
    "Entry is too long (8001 characters); one entry holds at most 8000. Split it into several entries");
  // Past the rough UTF-16 check that runs before cleaning: the same sentence, not "UTF-16 units".
  assert.equal(await errorText({ action: "write", content: "字".repeat(16001) }),
    "Entry is too long (16001 characters); one entry holds at most 8000. Split it into several entries");
  assert.equal((await rest("/v1/journal", { method: "POST", body: { content: emoji.repeat(8000) } })).status, 201);
  assert.equal((await rest("/v1/journal", { method: "POST", body: { content: emoji.repeat(8001) } })).status, 400);
  assert.equal(rows().length, 2);
});

test("two writes with one client_key at the same moment keep one entry and one index row", async () => {
  const [a, b] = await Promise.all([
    data({ action: "write", content: "同时写的。", client_key: "race" }),
    data({ action: "write", content: "同时写的。", client_key: "race" })
  ]);
  assert.equal(a.id, b.id);
  assert.deepEqual([a.created, b.created].sort(), [false, true]);
  assert.equal(rows().length, 1);
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM journal_fts").get() as any).n, 1);
});

test("a write that stores nothing without a client_key is an error, never a made-up entry", async () => {
  const statement = () => ({ bind() { return statement(); }, async first() { return null; } });
  const db = { prepare: statement, async batch() { return [{ meta: { changes: 0 } }, { meta: { changes: 0 } }]; } };
  await assert.rejects(writeJournalEntry(db as any, { namespace: "default", content: "x", entryDate: "2026-01-01", source: "mcp" }),
    /the entry was not written/);
  await assert.rejects(writeJournalEntry(db as any, { namespace: "default", content: "x", entryDate: "2026-01-01", source: "mcp", clientKey: "k" }),
    /the entry was not written/);
});

test("search pages with offset like list", async () => {
  for (let i = 1; i <= 5; i += 1) await data({ action: "write", content: `第${i}次看到萤火虫。`, date: daysAgo(10 - i) });
  const first = await call({ action: "search", query: "萤火虫", limit: 2 });
  assert.deepEqual(first.data.map((e: any) => e.content), ["第5次看到萤火虫。", "第4次看到萤火虫。"]);
  assert.deepEqual(first.paging, { limit: 2, has_more: true, next_offset: 2 });
  const second = await call({ action: "search", query: "萤火虫", limit: 2, offset: first.paging.next_offset });
  assert.deepEqual(second.data.map((e: any) => e.content), ["第3次看到萤火虫。", "第2次看到萤火虫。"]);
  const last = await call({ action: "search", query: "萤火虫", limit: 2, offset: 4 });
  assert.deepEqual(last.data.map((e: any) => e.content), ["第1次看到萤火虫。"]);
  assert.deepEqual(last.paging, { limit: 2, has_more: false, next_offset: null });
  const rested = await rest(`/v1/journal?q=${encodeURIComponent("萤火虫")}&limit=2&offset=2`);
  assert.deepEqual(rested.body.data.map((e: any) => e.content), ["第3次看到萤火虫。", "第2次看到萤火虫。"]);
});

test("REST with a key bound to one space stays in it; a malformed id is a 400, not a crash", async () => {
  const written = await rest("/v1/journal?namespace=wangshu", { method: "POST", key: "mcp-key", body: { content: "绑定钥匙写的。", namespace: "wangshu" } });
  assert.equal(written.status, 201);
  assert.equal(written.body.data.namespace, "default");
  assert.equal(rows("wangshu").length, 0);
  const other = await rest("/v1/journal?namespace=wangshu", { method: "POST", body: { content: "望舒的。" } });
  assert.deepEqual((await rest("/v1/journal?namespace=wangshu", { key: "mcp-key" })).body.data.map((e: any) => e.content), ["绑定钥匙写的。"]);
  assert.equal((await rest(`/v1/journal/${other.body.data.id}?namespace=wangshu`, { key: "mcp-key" })).status, 404);
  assert.equal((await rest(`/v1/journal/${other.body.data.id}?namespace=wangshu`, { method: "DELETE", key: "mcp-key" })).status, 404);
  assert.equal(rows("wangshu").length, 1);
  const bad = await rest("/v1/journal/%E0%A4%A");
  assert.equal(bad.status, 400);
  assert.equal((await rest("/v1/journal/%E0%A4%A", { method: "DELETE" })).status, 400);
});

test("md keeps the blank lines between paragraphs; importing it back adds nothing, and into an empty space it is word for word", async () => {
  const contents = ["第一段。\n\n第二段 #不是标签。\n\n\n第三段，前面两行空行。", "只有一段。", "反斜杠单独一行：\n\\\n\n\\\\\n结尾",
    // A ~~~ line would otherwise open a code fence, cut the entry in two and drop what is inside.
    "波浪线围栏：\n~~~\nlet a = 1\n~~~\n\\~~~ 本来就垫过的\n完"];
  for (const [i, content] of contents.entries()) {
    await writeJournalEntry(env.DB, { namespace: "default", content, entryDate: `2025-12-0${i + 1}`, source: "mcp",
      createdAt: `2025-12-0${i + 1}T09:30:00.000Z` });
  }
  const md = await rest("/v1/memories/export?format=md&namespace=default");
  assert.match(md.text, /- 2025-12-01 第一段。\n {2}\\\n {2}第二段 \\#不是标签。\n {2}\\\n {2}\\\n {2}第三段/);
  const entries = parseMemoryImport(md.text).entries.filter((e) => e.kind === "journal");
  assert.deepEqual(entries.map((e) => e.content), contents);

  const back = await rest("/v1/import/entries?namespace=default", { method: "POST", body: { fingerprint: "md-back", mode: "direct", entries } });
  assert.equal(back.body.data.counts.duplicate, 4);
  assert.equal(rows().length, 4);

  const fresh = await rest("/v1/import/entries?namespace=fresh", { method: "POST", body: { fingerprint: "md-fresh", mode: "direct", entries } });
  assert.equal(fresh.body.data.counts.journal, 4);
  assert.deepEqual(rows("fresh").map((r) => [r.entry_date, r.content]), contents.map((c, i) => [`2025-12-0${i + 1}`, c]));
});

test("an older md that merged the blank lines, or lost the line indents, is still recognised as already there", async () => {
  await writeJournalEntry(env.DB, { namespace: "default", content: "第一段。\n\n  第二段。  ", entryDate: "2025-12-01", source: "mcp" });
  const old = "## 手记 journal\n\n- 2025-12-01 第一段。\n  第二段。\n- 2025-12-02 另一天的新条目。\n";
  const entries = parseMemoryImport(old).entries;
  const result = await rest("/v1/import/entries?namespace=default", { method: "POST", body: { fingerprint: "old-md", mode: "direct", entries } });
  assert.equal(result.body.data.counts.duplicate, 1);
  assert.equal(result.body.data.counts.journal, 1);
  assert.equal(rows().length, 2);
});

test("two entries of one day that differ only in line breaks both arrive when imported together", async () => {
  const entries = ["床前明月光\n疑是地上霜", "床前明月光 疑是地上霜", "床前明月光\n疑是地上霜"].map((content) =>
    ({ kind: "journal", content, date: "2025-12-01", tags: [] }));
  const result = await rest("/v1/import/entries?namespace=default", { method: "POST", body: { fingerprint: "poem", mode: "direct", entries } });
  assert.equal(result.body.data.counts.journal, 2);
  assert.equal(result.body.data.counts.duplicate, 1);
  assert.deepEqual(rows().map((r) => r.content).sort(), ["床前明月光\n疑是地上霜", "床前明月光 疑是地上霜"].sort());
});

test("journal import: dates that do not exist are skipped with a warning before importing; future dates are let through", async () => {
  const future = addDaysToDateLabel(today(), 30, "UTC");
  const jsonl = [
    JSON.stringify({ kind: "aelios_export", version: 1 }),
    JSON.stringify({ kind: "journal", content: "二月没有三十一号。", entry_date: "2026-02-31", created_at: "2026-03-01T00:00:00.000Z" }),
    JSON.stringify({ kind: "journal", content: "备份里一条未来的。", entry_date: future, created_at: "2026-03-01T00:00:00.000Z" })
  ].join("\n");
  const parsed = parseMemoryImport(jsonl);
  assert.deepEqual(parsed.entries.map((e) => e.content), ["备份里一条未来的。"]);
  assert.equal(parsed.skipped, 1);
  assert.match(parsed.warnings.join("\n"), /手记的日期 2026-02-31 不存在/);
  const md = parseMemoryImport("## 手记 journal\n\n- 2026-02-31 不存在的日子。\n- 2026-02-28 存在的日子。\n");
  assert.deepEqual(md.entries.map((e) => e.date), ["2026-02-28"]);
  assert.match(md.warnings.join("\n"), /2026-02-31 不存在/);

  const result = await rest("/v1/import/entries?namespace=default", { method: "POST", body: { fingerprint: "future", mode: "direct", entries: parsed.entries } });
  assert.equal(result.body.data.counts.journal, 1);
  assert.equal(rows()[0].entry_date, future);
  // Sent straight to the endpoint, a journal entry with an impossible date is refused as invalid.
  const bad = await rest("/v1/import/entries?namespace=default", { method: "POST", body: { fingerprint: "bad", mode: "direct",
    entries: [{ kind: "journal", content: "x", date: "2026-02-31", tags: [] }] } });
  assert.equal(bad.status, 400);
});

test("import limits count code points per kind: a 5000-character journal entry passes, a 4001-character memory does not", async () => {
  const send = (entries: any[]) => rest("/v1/import/entries?namespace=default", { method: "POST", body: { fingerprint: "limits", mode: "direct", entries } });
  const ok = await send([{ kind: "journal", content: "字".repeat(5000), date: "2025-12-01", tags: [] },
    { kind: "journal", content: "😀".repeat(7000), date: "2025-12-02", tags: [] }]);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.counts.journal, 2);
  const tooLong = await send([{ kind: "memory", content: "字".repeat(4001), tags: [] }]);
  assert.equal(tooLong.status, 400);
  assert.match(tooLong.body.error.message, /entries\[0\] is not a valid entry/);
  // A memory of 4000 emoji is 8000 UTF-16 units but 4000 characters: it is let through.
  const emoji = await send([{ kind: "memory", content: "😀".repeat(4000), tags: [] }]);
  assert.equal(emoji.status, 200);
  assert.equal(emoji.body.data.counts.failed, 0, JSON.stringify(emoji.body.data.counts));
});
