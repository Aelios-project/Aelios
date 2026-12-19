import { strict as assert } from "node:assert";
import { beforeEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import worker from "../src/index";
import { invalidateSettingsCache } from "../src/gateway/config";
import {
  extractAnchorCandidates,
  findLexicalAnchors,
  glossaryTrigger,
  isRareDocFreq,
  LEXICAL_ANCHOR_MAX_DOC_FREQ,
  LEXICAL_ANCHOR_MAX_DOC_RATIO,
  LEXICAL_ANCHOR_MIN_TOTAL_FOR_RATIO,
  matchAnchorTerm
} from "../src/memory/lexicalAnchor";
import { tokenizeQuery } from "../src/memory/queryShape";
import { prepareSelectorCandidates, selectRecall, type SelectorInput } from "../src/memory/recallSelector";

(crypto.subtle as any).timingSafeEqual = (a: Uint8Array, b: Uint8Array) => timingSafeEqual(a, b);

let sqlite: DatabaseSync;
let db: any;
let env: any;
let ctx: any;
let pending: Promise<unknown>[];
let calls: any[];

function makeConfig() {
  return {
    version: 3,
    upstream: { address: "https://upstream.test/ai/v1" },
    identities: [{
      slug: "partner",
      namespace: "partner-a",
      keys: ["CHATBOX_API_KEY"],
      models: ["partner"]
    }]
  };
}

function insertMemory(id: string, content: string, namespace = "partner-a", importance = 0.5) {
  sqlite.prepare(
    `INSERT INTO memories (id, namespace, type, content, importance, confidence, status, created_at, updated_at)
     VALUES (?, ?, 'fact', ?, ?, 0.9, 'active', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z')`
  ).run(id, namespace, content, importance);
}

function insertGlossary(id: string, term: string, definition: string, aliases: string[] = [], namespace = "partner-a") {
  sqlite.prepare(
    `INSERT INTO glossary (id, namespace, term, aliases, definition, examples, status, updated_at)
     VALUES (?, ?, ?, ?, ?, '[]', 'active', '2026-10-01T00:00:00Z')`
  ).run(id, namespace, term, JSON.stringify(aliases), definition);
}

function lowScoreEnv(extra = {}) {
  return {
    AI: {
      async run(_model: string, data: any) {
        return { response: data.contexts.map((_: any, id: number) => ({ id, score: 0.05 })) };
      }
    },
    ...extra
  } as any;
}

const selectorInput = (query: string, contents: string[], extra: Partial<SelectorInput> = {}): SelectorInput => ({
  query,
  recent: [],
  maxItems: 2,
  entries: contents.map((content, i) => ({
    kind: "note",
    id: `m${i}`,
    namespace: "partner-a",
    content,
    recordedDate: "2026-10-01"
  })),
  ...extra
});

beforeEach(() => {
  sqlite?.close();
  sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync("migrations").filter((f: string) => f.endsWith(".sql")).sort()) {
    try {
      sqlite.exec(readFileSync(`migrations/${file}`, "utf8"));
    } catch (error) {
      if (!String(error).includes("fts5")) throw error;
    }
  }
  db = {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      let args: any[] = [];
      const api = {
        bind(...values: any[]) { args = values; return api; },
        async first() { return statement.get(...args) || null; },
        async all() { return { results: statement.all(...args) }; },
        async run() { const r = statement.run(...args); return { meta: { changes: r.changes } }; }
      };
      return api;
    },
    async batch(statements: any[]) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    }
  };
  invalidateSettingsCache();
  calls = [];
  pending = [];
  ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); } };
  env = {
    DB: db,
    RECALL_LEXICAL_ANCHORS: "true",
    CHATBOX_API_KEY: "owner-key",
    CLOUDFLARE_API_TOKEN: "cf-token",
    GATEWAY_CONFIG: JSON.stringify(makeConfig()),
    AI: {
      async run(model: string, data: any) {
        if (!model.includes("reranker")) throw new Error("embedding unavailable in test");
        return { response: data.contexts.map((_: any, id: number) => ({ id, score: 0.05 })) };
      }
    },
    MEMORY_QUEUE: { async send() {} }
  };
  globalThis.fetch = async (url: any, init: any) => {
    calls.push({ url: String(url), body: JSON.parse(init?.body as string) });
    return Response.json({
      model: "actual",
      choices: [{ index: 0, message: { content: "好呀。" }, finish_reason: "stop" }]
    });
  };
});

async function callGateway(body: any) {
  const req = new Request("https://aelios.test/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer owner-key", "content-type": "application/json" },
    body: JSON.stringify({ model: "partner", ...body })
  });
  const response = await worker.fetch(req, env, ctx);
  await response.text();
  await Promise.all(pending);
  const explainRow = sqlite.prepare(
    "SELECT payload_json FROM memory_events WHERE event_type = 'recall_explain' ORDER BY created_at DESC, rowid DESC LIMIT 1"
  ).get() as { payload_json: string } | undefined;
  return {
    response,
    prompt: calls.at(-1)?.body?.messages?.map((m: any) => m.content).join("\n") ?? "",
    explain: explainRow ? JSON.parse(explainRow.payload_json) : null
  };
}

test("isRareDocFreq enforces conservative absolute and ratio ceilings", () => {
  assert.equal(LEXICAL_ANCHOR_MAX_DOC_FREQ, 3);
  assert.equal(LEXICAL_ANCHOR_MAX_DOC_RATIO, 0.2);
  assert.equal(LEXICAL_ANCHOR_MIN_TOTAL_FOR_RATIO, 5);
  assert.equal(isRareDocFreq(0, 0), false);
  assert.equal(isRareDocFreq(0, 10), false);
  assert.equal(isRareDocFreq(1, 1), true);
  assert.equal(isRareDocFreq(1, 2), true);
  assert.equal(isRareDocFreq(2, 2), false);
  assert.equal(isRareDocFreq(2, 3), true);
  assert.equal(isRareDocFreq(3, 3), false);
  assert.equal(isRareDocFreq(1, 5), true);
  assert.equal(isRareDocFreq(2, 5), false);
  assert.equal(isRareDocFreq(2, 10), true);
  assert.equal(isRareDocFreq(3, 10), false);
  assert.equal(isRareDocFreq(3, 100), true);
  assert.equal(isRareDocFreq(4, 100), false);
});

test("only strong name forms are probed and code identifiers stay whole", () => {
  assert.deepEqual(extractAnchorCandidates("好讨厌记忆大师，真的很爱装"), ["记忆大师"]);
  assert.deepEqual(extractAnchorCandidates("看了 lmc-5 和 https://github.com/abc/lmc-7"), ["lmc-5"]);
  assert.deepEqual(extractAnchorCandidates("今天晚上喝奶茶，喊张伟，爱装饰品 coffee"), []);
  assert.equal(matchAnchorTerm("lmc-50", ["lmc-5"]), undefined);
  assert.equal(matchAnchorTerm("用 LMC-5 吧", ["lmc-5"]), "lmc-5");
});

test("tokenizeQuery preserves priority proper nouns and tail words within 12 tokens", () => {
  const longChinese = "今天早上出门买菜做了饭收拾屋子洗衣服晾衣服拖地擦桌子刚刚坐下来突然想到记忆大师";
  const withPriority = tokenizeQuery(longChinese, ["记忆大师"]);
  assert.ok(withPriority.length <= 12);
  assert.equal(withPriority[0], "记忆大师");

  const longWords = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu 记忆大师";
  const tailKept = tokenizeQuery(longWords, ["记忆大师"]);
  assert.ok(tailKept.length <= 12);
  assert.ok(tailKept.includes("记忆大师"));

  const probed = extractAnchorCandidates(longChinese);
  assert.ok(probed.includes("记忆大师"));
});

test("findLexicalAnchorTerms accepts rare proper nouns and glossary entries while rejecting frequent words", async () => {
  insertMemory("m1", "记忆大师很喜欢喝桂花乌龙。");
  insertMemory("m2", "老公今天下班带了草莓。");
  insertMemory("m3", "老公今天说周末想去爬山。");
  insertMemory("m4", "老公今天加班到九点。");
  insertMemory("m5", "老公今天忘记带伞了。");
  insertMemory("m6", "老公今天把花浇好了。");

  const probe = (query: string, glossaryTerms: string[] = []) =>
    findLexicalAnchors(db, { namespace: "partner-a", cleanQuery: query, glossaryTerms, now: Date.now() });
  assert.deepEqual((await probe("刚刚突然想到记忆大师")).terms, ["记忆大师"]);
  assert.deepEqual((await probe("老公今天忙吗")).terms, []);
  insertGlossary("g1", "老公", "就是你", ["大猪蹄子"]);
  const row = sqlite.prepare("SELECT * FROM glossary WHERE id = 'g1'").get() as any;
  assert.equal(glossaryTrigger("大猪蹄子在干嘛", row), "大猪蹄子");
  assert.equal(glossaryTrigger("今天忙吗", row), undefined);
  assert.deepEqual((await probe("老公今天忙吗", ["老公"])).terms, []);
});

test("anchors survive MAX_CANDIDATES=16 cutoff and low rerank scores in association mode", async () => {
  const entries = Array.from({ length: 24 }, (_, i) => ({
    kind: "note",
    id: `m${i}`,
    namespace: "partner-a",
    content: i === 22 ? "记忆大师是她的朋友。" : `普通记录第${i}条。`,
    recordedDate: "2026-10-01"
  }));
  const prepared = prepareSelectorCandidates({ query: "顺便聊聊记忆大师", recent: [], maxItems: 2, entries, anchorTerms: ["记忆大师"] });
  assert.equal(prepared.candidates.length, 16);
  assert.equal(prepared.candidates[0].entry.id, "m22");
  assert.equal(prepared.candidates[0].anchorTerm, "记忆大师");
  assert.equal(prepared.decisions.filter(d => d.reason === "candidate_budget").length, 8);

  const result = await selectRecall(lowScoreEnv(), {
    query: "顺便聊聊记忆大师",
    recent: [],
    maxItems: 2,
    entries,
    anchorTerms: ["记忆大师"]
  });
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].id, "m22");
  assert.equal(result.entries[0].anchorTerm, "记忆大师");
  const decision = result.decisions.find(d => d.id === "m22");
  assert.equal(decision?.reason, "lexical_anchor_selected");
  assert.equal(decision?.anchor_term, "记忆大师");
});

test("association mode reserves an extra slot for an anchor alongside a top normal hit, capped by maxItems", async () => {
  const envScores = {
    AI: {
      async run(_model: string, data: any) {
        return {
          response: data.contexts.map((c: any, id: number) => ({
            id,
            score: c.text.includes("猫") ? 0.92 : c.text.includes("咖啡") ? 0.85 : 0.1
          }))
        };
      }
    }
  } as any;
  const i = selectorInput(
    "随便聊聊记忆大师",
    ["你养了一只猫。", "你爱喝咖啡。", "记忆大师送过你一本书。"],
    { anchorTerms: ["记忆大师"], maxItems: 2 }
  );
  const both = await selectRecall(envScores, i);
  assert.deepEqual(both.entries.map(e => e.id), ["m0", "m2"]);
  assert.equal(both.decisions.find(d => d.id === "m2")?.reason, "lexical_anchor_selected");
  assert.equal(both.decisions.find(d => d.id === "m2")?.anchor_term, "记忆大师");
  assert.equal(both.decisions.find(d => d.id === "m0")?.reason, "rerank_selected");
  assert.equal(both.decisions.find(d => d.id === "m1")?.reason, "item_budget");

  const one = await selectRecall(envScores, { ...i, maxItems: 1 });
  assert.deepEqual(one.entries.map(e => e.id), ["m0"]);
  assert.equal(one.decisions.find(d => d.id === "m2")?.reason, "below_rerank_threshold");
});

test("multi-window anchor selects the matching window and drops anchor status if that window is already visible", async () => {
  const longText = `${"这是一段很久以前的无关闲聊。".repeat(40)}记忆大师后来去了成都。`;
  const i = selectorInput("顺便想到记忆大师", [longText], { anchorTerms: ["记忆大师"] });
  const kept = await selectRecall(lowScoreEnv(), i);
  assert.equal(kept.entries.length, 1);
  assert.match(kept.entries[0].content, /记忆大师后来去了成都/);
  assert.equal(kept.decisions[0].reason, "lexical_anchor_selected");

  const hidden = await selectRecall(lowScoreEnv(), {
    ...i,
    visible: "这是一段很久以前的无关闲聊。记忆大师后来去了成都。"
  });
  assert.equal(hidden.entries.length, 0);
  assert.equal(hidden.decisions[0].reason, "below_rerank_threshold");
});

test("a glossary alias can earn a backup only with a reranker score", async () => {
  const i: SelectorInput = {
    query: "大师兄最近怎样",
    recent: [],
    maxItems: 2,
    anchorTerms: ["大师兄"],
    entries: [{
      kind: "glossary",
      id: "glossary:记忆大师",
      namespace: "partner-a",
      content: "记忆大师: 咲咲的一个老朋友",
      anchorTerm: "大师兄"
    }]
  };
  const ranked = await selectRecall(lowScoreEnv(), i);
  assert.equal(ranked.entries.length, 1);
  assert.equal(ranked.decisions[0].reason, "lexical_anchor_selected");
  assert.equal(ranked.decisions[0].anchor_term, "大师兄");

  const failed = await selectRecall({} as any, i);
  assert.equal(failed.status, "lexical");
  assert.equal(failed.entries.length, 1);
  assert.equal(failed.decisions[0].reason, "lexical_fallback_selected");
  assert.equal(failed.decisions[0].anchor_term, undefined);
  assert.equal(failed.entries[0].anchorTerm, undefined);
});

test("gateway injects a rare proper noun despite low rerank score and logs lexical_anchor_selected", async () => {
  insertMemory("mem_master", "记忆大师很喜欢下围棋。");
  const { response, prompt, explain } = await callGateway({
    messages: [{ role: "user", content: "刚刚泡了杯茶，突然想起记忆大师" }]
  });
  assert.equal(response.headers.get("x-aelios-memory"), "injected");
  assert.match(prompt, /记忆大师很喜欢下围棋/);
  assert.equal(explain.items[0].reason, "lexical_anchor_selected");
  assert.equal(explain.items[0].anchor_term, "记忆大师");
  const decision = explain.decisions.find((d: any) => d.id === "mem_master");
  assert.equal(decision?.reason, "lexical_anchor_selected");
  assert.equal(decision?.anchor_term, "记忆大师");
});

test("gateway does not anchor high-frequency words under low rerank score", async () => {
  for (let i = 0; i < 5; i++) {
    insertMemory(`mem_common_${i}`, `老公今天做了第${i}顿晚饭。`);
  }
  const { response, prompt, explain } = await callGateway({
    messages: [{ role: "user", content: "老公今天累不累呀" }]
  });
  assert.equal(response.headers.get("x-aelios-memory"), "empty");
  assert.doesNotMatch(prompt, /Aelios 记忆/);
  assert.ok(explain.decisions.every((d: any) => d.reason !== "lexical_anchor_selected"));
});

test("gateway triggers a rare proper noun at the end of a long unbroken Chinese message", async () => {
  insertMemory("mem_master", "记忆大师其实怕黑。");
  const longQuery = "今天早上出门的时候顺便买了一杯咖啡然后又去楼下取了个快递回家坐下来歇了一会儿突然想到记忆大师";
  const { response, prompt, explain } = await callGateway({
    messages: [{ role: "user", content: longQuery }]
  });
  assert.equal(response.headers.get("x-aelios-memory"), "injected");
  assert.match(prompt, /记忆大师其实怕黑/);
  assert.equal(explain.items[0].reason, "lexical_anchor_selected");
  assert.equal(explain.items[0].anchor_term, "记忆大师");
});

test("gateway skips a rare proper-noun anchor already visible in conversation history", async () => {
  insertMemory("mem_master", "记忆大师其实怕黑。");
  const { response, explain } = await callGateway({
    messages: [
      { role: "user", content: "记忆大师其实怕黑。" },
      { role: "assistant", content: "嗯，我记住了。" },
      { role: "user", content: "刚刚又想到记忆大师" }
    ]
  });
  assert.equal(response.headers.get("x-aelios-memory"), "empty");
  assert.equal(explain.decisions.find((d: any) => d.id === "mem_master")?.reason, "already_visible");
});

test("gateway promotes a glossary-registered term even when it appears in many memories", async () => {
  for (let i = 0; i < 5; i++) {
    insertMemory(`mem_m_${i}`, `记忆大师的第${i}件趣事。`);
  }
  insertGlossary("glo_m", "记忆大师", "咲咲认识的老朋友");
  const { response, prompt, explain } = await callGateway({
    messages: [{ role: "user", content: "刚刚路过书店想到记忆大师" }]
  });
  assert.equal(response.headers.get("x-aelios-memory"), "injected");
  assert.match(prompt, /记忆大师/);
  assert.equal(explain.items[0].reason, "lexical_anchor_selected");
  assert.equal(explain.items[0].anchor_term, "记忆大师");
});

test("gateway rescues a rare anchor memory even when 12 higher-importance memories crowd out lexical topK", async () => {
  for (let i = 0; i < 14; i++) {
    insertMemory(`mem_pad_${i}`, `咖啡馆第${i}次记录。`, "partner-a", 1.0);
  }
  insertMemory("mem_master", "记忆大师推荐过那家店。", "partner-a", 0.1);
  const { response, prompt, explain } = await callGateway({
    messages: [{ role: "user", content: "刚刚路过咖啡馆想起记忆大师" }]
  });
  assert.equal(response.headers.get("x-aelios-memory"), "injected");
  assert.match(prompt, /记忆大师推荐过那家店/);
  assert.equal(explain.items[0].reason, "lexical_anchor_selected");
  assert.equal(explain.items[0].anchor_term, "记忆大师");
});

const masterQuery = "好讨厌记忆大师，真的很爱装";
const marketQuery = "今天下午去超市买了牛奶面包鸡蛋还有水果然后回家做饭洗碗看书";

async function explicitRecall(route: "rest" | "mcp", query: string, extra = {}) {
  const args = { namespace: "partner-a", query, k: 5, ...extra };
  const body = route === "rest" ? args : {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "recall", arguments: args }
  };
  const response = await worker.fetch(new Request(
    route === "rest" ? "https://aelios.test/v1/memory/recall" : "https://aelios.test/mcp", {
      method: "POST",
      headers: { authorization: "Bearer owner-key", "content-type": "application/json" },
      body: JSON.stringify(body)
    }), env, ctx);
  assert.equal(response.status, 200);
  const result = await response.json() as any;
  return (route === "rest" ? result.data : result.result.structuredContent.data.hits) as
    Array<{ id: string; content: string; score: number }>;
}

function mockRerank(score: number) {
  env.AI.run = async (_model: string, data: any) => ({
    response: data.contexts.map((_: unknown, id: number) => ({ id, score }))
  });
}

for (const route of ["rest", "mcp"] as const) {
  test(`${route} keeps just the named card at 0.1 despite competing top-k hits`, async () => {
    env.RECALL_LEXICAL_ANCHORS = "true";
    mockRerank(0.1);
    for (let i = 0; i < 15; i++) insertMemory(`rain${i}`, `她讨厌下雨天出门，记录${i}`);
    insertMemory("master", "记忆大师是她的朋友。", "partner-a", 0.1);
    insertMemory("decor", "可爱装饰品店");
    const hits = await explicitRecall(route, masterQuery);
    assert.deepEqual(hits.map(h => h.id), ["master"]);
    assert.equal(hits[0].score, 0.1);
    assert.deepEqual(await explicitRecall(route, masterQuery, { types: ["preference"] }), []);
    assert.deepEqual(await explicitRecall(route, masterQuery, { min_score: 0.3 }), []);
  });

  test(`${route} retains the original supermarket hit when no anchor matches`, async () => {
    env.RECALL_LEXICAL_ANCHORS = "true";
    mockRerank(0.5);
    insertMemory("market", "超市有牛奶。");
    assert.deepEqual((await explicitRecall(route, marketQuery)).map(h => h.id), ["market"]);
  });
}

test("rare ordinary words, incidental names, URL components and cross-word fragments get no exemption", async () => {
  env.RECALL_LEXICAL_ANCHORS = "true";
  const cases = [
    [masterQuery, "她讨厌下雨天出门。"],
    [masterQuery, "可爱装饰品店。"],
    ["今天心情不好，晚上不想吃饭", "晚上去吃火锅。"],
    ["贴一个 https://github.com/foo/lmc-5 链接", "论文仓库在 github，lmc-5。"],
    ["路上听到有人喊张伟", "张伟婚礼。"],
    ["今天好累，想喝奶茶", "她爱喝奶茶。"],
    ["I love coffee", "coffee is hot"]
  ];
  for (const [i, [, text]] of cases.entries()) insertMemory(`case${i}`, text);
  for (const [query] of cases) {
    const { response } = await callGateway({ messages: [{ role: "user", content: query }] });
    assert.equal(response.headers.get("x-aelios-memory"), "empty", query);
  }
});

test("long queries without a confirmed anchor preserve main's first eight lookup terms", () => {
  assert.deepEqual(tokenizeQuery(marketQuery).slice(0, 8),
    [marketQuery, "今天", "天下", "下午", "午去", "去超", "超市", "市买"]);
});

test("default off keeps the original floors, even with a glossary entry", async () => {
  delete env.RECALL_LEXICAL_ANCHORS;
  insertMemory("master", "记忆大师是她的朋友。");
  insertGlossary("g", "记忆大师", "老朋友");
  const { response } = await callGateway({ messages: [{ role: "user", content: masterQuery }] });
  assert.equal(response.headers.get("x-aelios-memory"), "empty");
  for (const route of ["rest", "mcp"] as const) {
    assert.deepEqual(await explicitRecall(route, masterQuery), []);
  }
});

test("only one card may pass below the ordinary floor, even for two verified names", async () => {
  insertMemory("one", "记忆大师写了一封信。");
  insertMemory("two", "茶艺大师住在山上。");
  const query = "提到茶艺大师和记忆大师";
  const { explain } = await callGateway({ messages: [{ role: "user", content: query }] });
  assert.equal(explain.injected, 1);
  assert.equal(explain.items[0].reason, "lexical_anchor_selected");
  assert.equal(explain.decisions.filter((d: any) => d.reason === "below_rerank_threshold").length, 1);
  for (const route of ["rest", "mcp"] as const) {
    assert.equal((await explicitRecall(route, query)).length, 1);
  }
});

test("the backup floor rejects near-zero scores and long aliases keep their actual trigger", async () => {
  mockRerank(0.04);
  insertMemory("one", "记忆大师写了一封信。");
  assert.deepEqual(await allRoutes(masterQuery), noHits);
  mockRerank(0.06);
  assert.deepEqual(await allRoutes(masterQuery), sameHit("one"));
  insertGlossary("g", "夜航", "她认识的朋友", ["小夜曲"]);
  mockRerank(0.1);
  const { explain } = await callGateway({ messages: [{ role: "user", content: "聊聊小夜曲吧" }] });
  assert.equal(explain.items[0].anchor_term, "小夜曲");
  insertMemory("ghost", "小夜曲参加了聚会。");
  for (const route of ["rest", "mcp"] as const) {
    const hits = await explicitRecall(route, "聊聊小夜曲吧");
    assert.deepEqual(hits.map(h => h.id), ["ghost"]);
  }
});

test("active document frequency ignores expired, archived, replaced and foreign cards", async () => {
  for (const id of ["live", "old", "archived", "replaced"]) insertMemory(id, `记忆大师是她的朋友。资料 ${id}`);
  insertMemory("foreign", "记忆大师的资料", "another-space");
  sqlite.exec(`UPDATE memories SET status = 'archived' WHERE id = 'archived';
    UPDATE memories SET version_status = 'superseded' WHERE id = 'replaced';
    INSERT INTO memory_lifecycle(memory_id, namespace, valid_until) VALUES('old','partner-a','2020-01-01');`);
  const hits = await explicitRecall("rest", masterQuery);
  assert.deepEqual(hits.map(h => h.id), ["live"]);
  for (let i = 0; i < 3; i++) insertMemory(`more${i}`, `记忆大师的补充 ${i}`);
  for (let i = 0; i < 20; i++) insertMemory(`pad${i}`, `其他资料 ${i}`);
  assert.deepEqual(await explicitRecall("rest", masterQuery), []);
  const { response } = await callGateway({ messages: [{ role: "user", content: masterQuery }] });
  assert.equal(response.headers.get("x-aelios-memory"), "empty");
});

test("the probe skips ordinary chat and stays within the D1 statement limits", async () => {
  let statements = 0;
  const counted = { prepare(sql: string) {
    statements++;
    assert.ok(sql.split("UNION ALL").length <= 5);
    assert.ok((sql.match(/\?/g) ?? []).length <= 100);
    assert.doesNotMatch(sql, /\bLIKE\b/i);
    return db.prepare(sql);
  }} as D1Database;
  const probe = (query: string) => findLexicalAnchors(counted, {
    cleanQuery: query, namespace: "partner-a", glossaryTerms: [], now: Date.now()
  });
  await probe(marketQuery);
  assert.equal(statements, 0);
  insertMemory("name", "记忆大师是她的朋友。");
  assert.deepEqual((await probe("abc-1 abc-2 abc-3 abc-4 abc-5 记忆大师")).terms, ["记忆大师"]);
  assert.equal(statements, 1);
});

test("one mixed chat promotes the name alone and records the real trigger", async () => {
  insertMemory("master", "记忆大师是她的朋友。");
  insertMemory("rain", "她讨厌下雨天出门。");
  insertMemory("store", "可爱装饰品店。");
  mockRerank(0.1);
  const { prompt, explain } = await callGateway({ messages: [{ role: "user", content: masterQuery }] });
  assert.match(prompt, /记忆大师是她的朋友/);
  assert.doesNotMatch(prompt, /下雨天|装饰品/);
  assert.deepEqual(explain.items.map((item: any) => [item.id, item.reason, item.anchor_term]),
    [["master", "lexical_anchor_selected", "记忆大师"]]);
});

test("REST and MCP do not displace a regular hit at k=1", async () => {
  insertMemory("master", "记忆大师是她的朋友。");
  insertMemory("market", "超市有牛奶。", "partner-a", 1);
  env.AI.run = async (_model: string, data: any) => ({
    response: data.contexts.map((c: any, id: number) => ({ id, score: c.text.includes("超市") ? 0.9 : 0.1 }))
      .sort((a: any, b: any) => b.score - a.score).slice(0, data.top_k)
  });
  for (const route of ["rest", "mcp"] as const) {
    const query = `${marketQuery}顺路遇见记忆大师`;
    assert.deepEqual((await explicitRecall(route, query, { k: 1 })).map(h => h.id), ["market"]);
  }
});

test("a prior glossary match does not give a thin follow-up a new low-score exemption", async () => {
  insertGlossary("g", "夜航", "讲过的事情", ["耿鬼"]);
  const { response } = await callGateway({ messages: [
    { role: "user", content: "聊聊耿鬼吧" },
    { role: "assistant", content: "好。" },
    { role: "user", content: "然后呢" }
  ] });
  assert.equal(response.headers.get("x-aelios-memory"), "empty");
});

async function allRoutes(query: string) {
  const rest = await explicitRecall("rest", query);
  const mcp = await explicitRecall("mcp", query);
  const { response, explain } = await callGateway({ messages: [{ role: "user", content: query }] });
  assert.equal(response.status, 200);
  return {
    rest: rest.map(h => h.id),
    mcp: mcp.map(h => h.id),
    gateway: (explain?.items ?? []).map((h: { id: string }) => h.id)
  };
}

const noHits = { rest: [], mcp: [], gateway: [] };
const sameHit = (id: string) => ({ rest: [id], mcp: [id], gateway: [id] });

for (const [term, query] of [
  ["那个老师", "那个老师真烦，又拖堂"],
  ["去看医生", "明天要去看医生，好烦"],
  ["数学老师", "我们数学老师今天又拖堂了"],
  ["一个大师", "刷到一个大师在讲风水，好扯"],
  ["新闻联播", "隔壁又在放《新闻联播》好吵"],
  ["我的妈妈", "今天的作文题目是《我的妈妈》"],
  ["utf-8", "这个文件编码是 utf-8 吗"],
  ["error-404", "报错 error-404 了，页面打不开"],
  ["iphone-15", "这个链接打不开 apple.com/cn/iphone-15 帮我看看"],
  ["user_id2", "贴段代码\n```js\nconst user_id2 = load()\n```"],
  ["user_id2", "const user_id2 = load()"]
]) {
  test(`no low-score exemption for incidental text: ${query}`, async () => {
    mockRerank(0.1);
    insertMemory("noise", `${term}是她过去提到过的内容。`);
    assert.deepEqual(await allRoutes(query), noHits);
  });
}

test("short glossary terms and aliases do not earn a free pass inside other words or on their own", async () => {
  mockRerank(0.1);
  insertGlossary("g", "大白", "她的老朋友", ["小白"]);
  insertMemory("white", "大白是她的朋友。");
  insertMemory("alias", "小白是她的朋友。");
  for (const query of ["今天吃了一颗大白兔奶糖", "晚饭炒了个小白菜", "聊聊大白", "小白"]) {
    assert.deepEqual(await allRoutes(query), noHits, query);
  }
});

test("a proper name does not need a matching title suffix", async () => {
  mockRerank(0.1);
  for (const [id, name, query] of [
    ["friend", "张伟", "刚想起张伟"],
    ["cat", "小咪", "聊聊小咪"],
    ["teacher", "王老师", "刚刚见到王老师"],
    ["alice", "Alice", "昨天见到 Alice"],
    ["model", "SAG2", "聊聊 SAG2"],
    ["ghost", "耿鬼", "「耿鬼」"],
    ["book", "三体", "《三体》"]
  ]) {
    insertMemory(id, `${name}是她经常提到的名字。`);
    assert.deepEqual(await allRoutes(query), sameHit(id), query);
  }
  assert.deepEqual(await allRoutes("【耿鬼】"), sameHit("ghost"));
});

test("equal raw scores prefer query order, then stable id, even after REST delivery decay", async () => {
  mockRerank(0.1);
  insertMemory("a", "记忆大师写过歌。");
  insertMemory("z", "茶艺大师写过书。");
  const query = "提到茶艺大师和记忆大师";
  for (let i = 0; i < 2; i++) assert.deepEqual(await allRoutes(query), sameHit("z"));
});

test("the same term on two eligible cards breaks a tie by stable id", async () => {
  mockRerank(0.1);
  insertMemory("z", "记忆大师写过书。");
  insertMemory("a", "记忆大师写过歌。");
  insertMemory("other", "另一个话题。");
  for (let i = 0; i < 2; i++) assert.deepEqual(await allRoutes(masterQuery), sameHit("a"));
});

test("a bare common noun and a matching sentence subject need more evidence", async () => {
  insertMemory("drink", "奶茶是她最爱的饮料。");
  insertMemory("food", "草莓蛋糕是她最爱的甜点。");
  insertMemory("drink2", "冰美式是她最爱的饮料。");
  for (const query of ["聊聊奶茶", "想到草莓蛋糕", "冰美式"]) {
    assert.deepEqual(await allRoutes(query), noHits, query);
  }
});

test("a registered identifier in a bare URL or code is not a glossary trigger", async () => {
  insertGlossary("g", "iphone-15", "手机", ["user_id2"]);
  insertMemory("phone", "iphone-15 是她的手机。");
  for (const query of ["apple.com/cn/iphone-15", "const user_id2 = load()", "`user_id2`"]) {
    assert.deepEqual(await allRoutes(query), noHits, query);
  }
});

test("normal hits lead and an association may use only one remaining slot", async () => {
  insertMemory("guitar", "吉他是她的乐器。");
  insertMemory("master", "记忆大师是她的朋友。");
  // A single CJK bigram alone does not clear explicit search's grounding gate.
  env.VECTORIZE = { async query() { return { matches: [{ id: "mem_guitar", score: 0.9 }] }; } };
  env.AI.run = async (_model: string, data: any) => !data.contexts ? { data: [[0.5]] } : ({
    response: data.contexts.map((c: any, id: number) => ({ id, score: c.text.includes("吉他") ? 0.9 : 0.1 }))
  });
  const query = "吉他，记忆大师";
  const ids = ["guitar", "master"];
  assert.deepEqual(await allRoutes(query), { rest: ids, mcp: ids, gateway: ids });
  for (const route of ["rest", "mcp"] as const) {
    assert.deepEqual((await explicitRecall(route, query, { k: 1 })).map(h => h.id), ["guitar"]);
  }
  env.MEMORY_FILTER_MAX_CANDIDATES = "1";
  for (const route of ["rest", "mcp"] as const) {
    assert.deepEqual((await explicitRecall(route, query)).map(h => h.id), ["guitar"]);
  }
  env.MEMORY_FILTER_MAX_OUTPUT = "1";
  const { explain } = await callGateway({ messages: [{ role: "user", content: query }] });
  assert.deepEqual(explain.items.map((h: any) => h.id), ["guitar"]);
});

test("yes enables the setting without exposing private selector metadata on MCP", async () => {
  env.RECALL_LEXICAL_ANCHORS = "yes";
  insertMemory("master", "记忆大师是她的朋友。");
  const hits = await explicitRecall("mcp", masterQuery);
  assert.equal(hits[0]?.id, "master");
  assert.ok(!("anchor_term" in hits[0]));
});

test("an incidental mention in the card cannot earn the low-score slot", async () => {
  mockRerank(0.1);
  insertMemory("noise", "散步时看到有人在卖记忆大师同款的帽子。");
  assert.deepEqual(await allRoutes(masterQuery), noHits);
});

test("hook injects the named subject but not the incidental title", async () => {
  insertMemory("master", "记忆大师是她的朋友。");
  insertMemory("noise", "数学老师是她提到的人。");
  for (const [content, expected] of [[masterQuery, "injected"], ["我们数学老师今天又拖堂了", "empty"]]) {
    const response = await worker.fetch(new Request("https://aelios.test/v1/hook/recall", {
      method: "POST",
      headers: { authorization: "Bearer owner-key", "content-type": "application/json" },
      body: JSON.stringify({ protocol: "messages", model: "partner",
        body: { model: "partner", messages: [{ role: "user", content }] } })
    }), env, ctx);
    assert.equal(response.status, 200);
    const result = await response.json() as any;
    assert.equal(result.memory, expected);
    if (expected === "injected") assert.match(result.patch, /记忆大师是她的朋友/);
  }
});

test("related cards do not inherit the named seed's exemption", async () => {
  env.RELATION_EXPANSION = "true";
  mockRerank(0.1);
  insertMemory("master", "记忆大师是她的朋友。");
  insertMemory("neighbor", "周末在家打扫卫生。");
  sqlite.exec("INSERT INTO memory_relations(src_id,dst_id,rel_type,weight,created_by,created_at) VALUES ('master','neighbor','supports',1,'test','2026-01-01')");
  assert.deepEqual(await allRoutes(masterQuery), sameHit("master"));
});

test("a gateway timeout restores the ordinary lexical ranking and one-slot association budget", async () => {
  const query = "吉他课，记忆大师";
  const input = selectorInput(query, ["吉他课，记忆大师同款吉他。", "记忆大师写过书。"], { anchorTerms: ["记忆大师"] });
  const result = await selectRecall({
    RECALL_RERANK_TIMEOUT_MS: "100", AI: { run: () => new Promise(() => {}) }
  } as any, input);
  assert.equal(result.reason, "reranker_timeout");
  assert.deepEqual(result.entries.map(e => e.id), ["m0"]);
  assert.equal(result.decisions[0].reason, "lexical_fallback_selected");
  assert.equal(result.decisions[1].reason, "item_budget");
});

test("a full batch of names cannot crowd out the leading regular gateway candidate", async () => {
  const names = Array.from({ length: 18 }, (_, i) => `记忆大师写过第${i}本书。`);
  const input = selectorInput("吉他，记忆大师", [...names, "吉他课改在周三。"], { anchorTerms: ["记忆大师"] });
  const { candidates } = prepareSelectorCandidates(input);
  assert.equal(candidates.length, 16);
  assert.ok(candidates.some(c => c.entry.id === "m18"));
});

test("a short alias can still qualify by normal relevance", async () => {
  mockRerank(0.8);
  insertGlossary("g", "大白", "她的朋友", ["小白"]);
  const { explain } = await callGateway({ messages: [{ role: "user", content: "聊聊小白" }] });
  assert.equal(explain.items[0].id, "glossary:大白");
  assert.equal(explain.decisions.find((d: any) => d.id === "glossary:大白")?.reason, "rerank_selected");
});

test("an English identity statement corroborates a name", async () => {
  insertMemory("alice", "Alice is my friend from school.");
  assert.deepEqual(await allRoutes("Alice"), sameHit("alice"));
});

for (const [query, text] of [
  ["讨厌加班", "加班写周报写到半夜，她很崩溃。"],
  ["加班", "加班写周报写到半夜，她很崩溃。"],
  ["想起红烧肉", "红烧肉又做咸了，她妈妈说下次少放酱油。"],
  ["今天联系了客服", "客服说退款要等三天。"],
  ["房东又提到房租", "房租说涨就涨，她很生气。"],
  ["昨晚看了电影", "电影：她最喜欢宫崎骏。"],
  ["火锅吗", "火锅说吃就吃，她们周三去了。"],
  ["睡觉", "睡觉说梦话是她的老毛病。"]
]) {
  test(`ordinary subjects get no backup: ${query}`, async () => {
    mockRerank(0.1);
    insertMemory("noise", text);
    assert.deepEqual(await allRoutes(query), noHits, query);
  });
}

test("embedded and possessive card wordings still corroborate a name", async () => {
  mockRerank(0.1);
  insertMemory("a", "群里的记忆大师今天又在群里装懂。");
  assert.deepEqual(await allRoutes(masterQuery), sameHit("a"));
});

test("a name after a speaker and a group still corroborates", async () => {
  mockRerank(0.1);
  insertMemory("a", "咲咲说群里那个记忆大师又在装懂。");
  assert.deepEqual(await allRoutes(masterQuery), sameHit("a"));
});

test("a possessive identifier after the name corroborates it", async () => {
  mockRerank(0.1);
  insertMemory("a", "记忆大师的 lmc-5（仓库公开）在比赛里拿了名次。");
  assert.deepEqual(await allRoutes(masterQuery), sameHit("a"));
});

test("sentence-initial names need no topic cue", async () => {
  mockRerank(0.1);
  insertMemory("friend", "张伟是她经常提到的名字。");
  assert.deepEqual(await allRoutes("张伟今天来找我了"), sameHit("friend"));
});

test("a one-word surname title can head a sentence", async () => {
  mockRerank(0.1);
  insertMemory("teacher", "王老师是她很喜欢的老师。");
  assert.deepEqual(await allRoutes("王老师今天又夸我了"), sameHit("teacher"));
});

test("a bare greeting word is not probed or backed up", async () => {
  mockRerank(0.1);
  assert.deepEqual(extractAnchorCandidates("晚安"), []);
  insertMemory("night", "晚安是她每天最后说的话。");
  assert.deepEqual(await allRoutes("晚安"), noHits);
});

test("a glossary row that fails the boundary check stays an ordinary hit", async () => {
  mockRerank(0.1);
  insertGlossary("g", "大白", "她家的猫");
  const response = await worker.fetch(new Request("https://aelios.test/v1/memory/recall", {
    method: "POST",
    headers: { authorization: "Bearer owner-key", "content-type": "application/json" },
    body: JSON.stringify({ namespace: "partner-a", query: "我家大白今天又拆家了", k: 5, include_prompt: true })
  }), env, ctx);
  assert.equal(response.status, 200);
  const result = await response.json() as any;
  assert.deepEqual(result.data, []);
  assert.equal(result.meta.glossary_hits, 1);
});

test("a glossary term inside a longer phrase gets no backup", async () => {
  mockRerank(0.1);
  insertGlossary("g", "棉花糖", "她小时候的零食");
  insertMemory("candy", "棉花糖是她小时候很喜欢的东西。");
  assert.deepEqual(await allRoutes("想起小时候吃的棉花糖"), noHits);
});

for (const [query, text] of [
  ["想起火锅", "火锅是她和朋友常去吃的。"],
  ["讨厌加班", "加班是同事们的日常。"],
  ["聊聊周末", "周末是她和猫待在一起的时间。"],
  ["关于睡觉", "睡觉是一个人的事。"],
  ["想起咖啡", "咖啡是她写项目时离不开的。"],
  ["想起烤牛肉", "烤牛肉是她和朋友常去吃的。"],
  ["聊聊烤牛肉", "菜单上烤牛肉是她的朋友推荐的。"],
  ["讨厌加班", "加班的记录她都留着。"],
  ["想起毕业", "毕业的论文她写了三个月。"],
  ["聊聊公司", "公司的项目又延期了。"],
  ["关于工作", "工作的资料都放在网盘里。"],
  ["聊聊学校作业", "学校作业的个人记录。"],
  ["想起毕业论文", "毕业论文写了三个月。"],
  ["聊聊周末加班", "周末加班今天又开始了。"],
  ["想起工作计划", "工作计划是她的朋友制定的。"],
  ["妈妈在做饭", "妈妈是她最亲的家人。"],
  ["老板说要加班", "老板是一个很凶的人。"],
  ["宝宝今天去打疫苗", "宝宝是她养的猫。"],
  ["想起生日会", "朋友生日会又办砸了。"],
  ["想起红包雨", "群里的红包雨又来了。"],
  ["想起红包雨", "群友红包雨又来了。"],
  ["想起红烧肉", "我家红烧肉又做咸了。"]
]) {
  test(`everyday words lack name evidence: ${query} / ${text}`, async () => {
    insertMemory("noise", text);
    for (const score of [0.06, 0.1]) {
      mockRerank(score);
      assert.deepEqual(await allRoutes(query), noHits, String(score));
    }
  });
}

test("ordinary statements and forms of address do not start probes", () => {
  for (const query of ["老板说要加班", "妈妈在做饭", "火锅很好吃", "加班真的很累", "姐姐来找我了",
    "男朋友今天没回消息", "宝宝今天去打疫苗", "朋友今天来找我了", "明天要去看医生", "晚安", "哈哈哈哈"]) {
    assert.deepEqual(extractAnchorCandidates(query), [], query);
  }
});

for (const [query, text] of [
  [masterQuery, "记忆大师是她群里的朋友。"],
  [masterQuery, "记忆大师说自己什么都记得。"],
  [masterQuery, "群友“记忆大师”（女，住在上海）在群里说话。"],
  [masterQuery, "她说记忆大师又在群里装懂了。"],
  ["记忆大师真的很爱装", "记忆大师是她的朋友。"],
  ["张伟最近怎么样", "张伟是她经常提到的名字。"],
  ["小咪最近怎么样", "她家的小咪特别黏人。"],
  ["小咪呢", "她的猫名叫小咪。"],
  ["聊聊小咪", "她家的小咪特别黏人。"],
  ["想起张伟", "高中同学张伟去年结婚了。"],
  ["聊聊lmc-5", "lmc-5：她实验室的服务器。"],
  ["Alice said hi", "Alice is my friend from school."],
  ["想起小红帽", "同事小红帽（女，上海人）今天搬家。"],
  ["想起小红帽", "群友「小红帽」今天搬家。"]
]) {
  test(`named topic: ${query} / ${text}`, async () => {
    insertMemory("name", text);
    mockRerank(0.06);
    assert.deepEqual(await allRoutes(query), sameHit("name"));
  });
}

test("registered names and aliases support conversational contexts without matching a longer noun", async () => {
  insertGlossary("g", "棉花糖", "她的猫", ["小棉球"]);
  insertMemory("cat", "棉花糖今天又掉毛了。");
  insertMemory("alias", "小棉球今天又掉毛了。");
  mockRerank(0.06);
  for (const query of ["和棉花糖在玩", "我的棉花糖又胖了", "去找棉花糖了", "我家棉花糖又掉毛了", "今天棉花糖吐了", "带棉花糖去打针", "带小棉球去打针"]) {
    const hits = await allRoutes(query);
    const id = query.includes("小棉球") ? "alias" : "cat";
    assert.deepEqual(hits.rest, [id], query);
    assert.deepEqual(hits.mcp, [id], query);
    assert.equal(hits.gateway.length, 1, query);
    assert.ok([id, "glossary:棉花糖"].includes(hits.gateway[0]), query);
  }
  assert.deepEqual(await allRoutes("今天棉花糖机坏了"), noHits);
});

test("reranker errors grant no bonus for incidental words", async () => {
  env.AI.run = async () => { throw new Error("offline"); };
  insertMemory("food", "火锅是她和朋友常去吃的。");
  insertMemory("boss", "老板是一个很凶的人。");
  for (const query of ["想起火锅", "老板说要加班"]) {
    env.RECALL_LEXICAL_ANCHORS = "false";
    const baseline = await allRoutes(query);
    env.RECALL_LEXICAL_ANCHORS = "true";
    assert.deepEqual(await allRoutes(query), baseline, query);
    const { explain } = await callGateway({ messages: [{ role: "user", content: query }] });
    assert.equal(explain.selection.status, "lexical");
    assert.ok(explain.decisions.every((d: any) => !d.anchor_term && d.reason !== "lexical_anchor_selected"));
  }
});

test("invalid deployed floors fall back to 0.05 while explicit zero stays valid", async () => {
  insertMemory("name", "记忆大师是她的朋友。");
  for (const value of ["", " ", "-0.5", "abc", "2", "Infinity", "0x0"]) {
    env.RECALL_LEXICAL_ANCHOR_MIN_SCORE = value;
    mockRerank(0);
    assert.deepEqual(await allRoutes(masterQuery), noHits, value);
    mockRerank(0.05);
    assert.deepEqual(await allRoutes(masterQuery), sameHit("name"), value);
  }
  env.RECALL_LEXICAL_ANCHOR_MIN_SCORE = "0";
  mockRerank(0);
  assert.deepEqual(await allRoutes(masterQuery), sameHit("name"));
});

test("admin validates the backup floor on save and can repair old invalid values", async () => {
  const key = "RECALL_LEXICAL_ANCHOR_MIN_SCORE";
  env.GATEWAY_CONFIG = JSON.stringify({ ...makeConfig(), settings: { [key]: "-1", CHAT_MODEL: "keep" } });
  const save = (value: string) => worker.fetch(new Request("https://aelios.test/api/gateway/config", {
    method: "PATCH", headers: { authorization: "Bearer owner-key", "content-type": "application/json" },
    body: JSON.stringify({ settings: { [key]: value } })
  }), env, ctx);
  for (const value of ["-0.5", "abc", "2", "Infinity", "0x0"]) {
    const response = await save(value);
    assert.equal(response.status, 400, value);
    assert.match(await response.text(), /RECALL_LEXICAL_ANCHOR_MIN_SCORE/);
  }
  for (const value of ["0", "1", ".06", "0.1", " "]) {
    const response = await save(value);
    assert.equal(response.status, 200, value);
    const { settings } = await response.json() as any;
    assert.equal(settings[key], value.trim() || undefined);
    assert.equal(settings.CHAT_MODEL, "keep");
  }
});

test("unconfirmed terms do not change lexical search priority, while a matching tag confirms a literal name", async () => {
  insertMemory("note", "青花瓷的个人记录。");
  const probe = () => findLexicalAnchors(db, {
    cleanQuery: "想起青花瓷", namespace: "partner-a", glossaryTerms: [], now: Date.now()
  });
  assert.deepEqual((await probe()).terms, []);
  sqlite.exec(`UPDATE memories SET tags = '["青花瓷"]' WHERE id = 'note'`);
  assert.deepEqual((await probe()).terms, ["青花瓷"]);
  assert.deepEqual(await allRoutes("想起青花瓷"), sameHit("note"));
});

test("a missing reranker score cannot fill an otherwise empty backup slot", async () => {
  const result = await selectRecall({} as any, {
    query: "聊聊蓝天使", recent: [], maxItems: 2,
    entries: [{ kind: "glossary", namespace: "partner-a", id: "g", content: "青鸟: 她的朋友", anchorTerm: "蓝天使" }]
  });
  assert.equal(result.status, "lexical");
  assert.deepEqual(result.entries, []);
});

test("explicit recall does not treat a disabled reranker's hybrid score as a backup score", async () => {
  env.ENABLE_MEMORY_RERANKER = "false";
  env.RECALL_MIN_SCORE = "1";
  env.RECALL_LEXICAL_ANCHOR_MIN_SCORE = "0";
  insertMemory("name", "记忆大师是她的朋友。");
  for (const route of ["rest", "mcp"] as const) assert.deepEqual(await explicitRecall(route, masterQuery), []);
});

test("a normal high score still selects a common noun rejected for backup", async () => {
  insertMemory("food", "火锅是她和朋友常去吃的。");
  // A lone two-character overlap needs vector support in explicit search.
  env.VECTORIZE = { async query() { return { matches: [{ id: "mem_food", score: 0.9 }] }; } };
  for (const score of [0.02, 0.06, 0.1, 0.5]) {
    env.AI.run = async (_model: string, data: any) => !data.contexts ? { data: [[0.5]] } : ({
      response: data.contexts.map((_: unknown, id: number) => ({ id, score }))
    });
    assert.deepEqual(await allRoutes("想起火锅"), score === 0.5 ? sameHit("food") : noHits);
  }
});

test("REST checks the raw floor and reports the decayed ranking score", async () => {
  env.MEMORY_INJECT_DECAY_FACTOR = "0.5";
  insertMemory("name", "记忆大师是她的朋友。");
  mockRerank(0.051);
  assert.equal((await explicitRecall("rest", masterQuery))[0]?.score, 0.051);
  assert.equal((await explicitRecall("rest", masterQuery))[0]?.score, 0.0255);
});

for (const content of ["记忆大师的个人记录。", "记忆大师的资料。", "记忆大师的卡片。", "记忆大师是个很温柔的人。"]) {
  test(`a generic description alone no longer corroborates a name: ${content}`, async () => {
    insertMemory("note", content);
    mockRerank(0.1);
    assert.deepEqual(await allRoutes(masterQuery), noHits);
  });
}

async function automatic(query: string, extra: Record<string, unknown> = {}, key = "owner-key", status = 200) {
  const response = await worker.fetch(new Request("https://aelios.test/v1/memory/recall", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ mode: "auto", namespace: "partner-a", query, ...extra })
  }), env, ctx);
  assert.equal(response.status, status);
  return await response.json() as { patch: string; recall_id: string; meta: { backend: string } };
}

async function ingest(extra: Record<string, unknown>, key = "owner-key") {
  const response = await worker.fetch(new Request("https://aelios.test/v1/memory/ingest", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ namespace: "partner-a", source: "aelios-resident",
      messages: [{ role: "user", content: masterQuery }, { role: "assistant", content: "嗯。" }], ...extra })
  }), env, ctx);
  assert.equal(response.status, 200);
  await Promise.all(pending);
}

const injected = () => sqlite.prepare("SELECT memory_id, turn_id FROM memory_injection_receipts ORDER BY memory_id").all()
  .map(row => `${row.memory_id}@${row.turn_id}`);

function autoReceipt(id: string) {
  const row = sqlite.prepare("SELECT payload_json FROM memory_events WHERE event_type='recall_explain' AND id=?")
    .get(id) as { payload_json: string };
  return JSON.parse(row.payload_json);
}

test("automatic REST uses the gateway floor while explicit REST and MCP keep theirs", async () => {
  delete env.RECALL_LEXICAL_ANCHORS;
  insertMemory("note", "记忆大师是她的朋友。");
  mockRerank(0.2);
  const auto = await automatic(masterQuery, { identity: "partner", k: 5, min_score: 0, include_prompt: true });
  assert.equal(auto.patch, "");
  assert.equal(auto.meta.backend, "auto-recall");
  assert.equal(autoReceipt(auto.recall_id).selection.threshold, 0.25);
  assert.equal(sqlite.prepare("SELECT * FROM memory_injection_receipts").get(), undefined);
  for (const route of ["rest", "mcp"] as const) {
    assert.deepEqual((await explicitRecall(route, masterQuery)).map(hit => hit.id), ["note"]);
  }
});

test("box and gateway share the final selection and only the block lifetime changes", async () => {
  insertMemory("guitar", "吉他是她的乐器。");
  insertMemory("master", "记忆大师是她的朋友。");
  insertMemory("second", "吉他课改在周三。");
  env.AI.run = async (_model: string, data: any) => ({
    response: data.contexts.map((c: any, id: number) => ({ id,
      score: c.text.includes("记忆大师") ? 0.06 : c.text.includes("周三") ? 0.8 : 0.9 }))
  });
  const query = "吉他，记忆大师";
  const box = await automatic(query, { identity: "partner", k: 5 });
  const receipt = autoReceipt(box.recall_id);
  assert.deepEqual(receipt.items.map((h: any) => h.id), ["guitar", "master"]);
  assert.equal(receipt.items[1].reason, "lexical_anchor_selected");
  assert.equal(receipt.items[1].anchor_term, "记忆大师");
  assert.match(box.patch, /可供后续参考/);
  assert.equal(calls.length, 0);
  assert.equal(sqlite.prepare("SELECT * FROM messages").get(), undefined);
  assert.deepEqual(injected(), []);
  await ingest({ recall_id: box.recall_id });
  assert.deepEqual(injected(), [`guitar@${box.recall_id}`, `master@${box.recall_id}`]);
  const gateway = await callGateway({ messages: [{ role: "user", content: query }] });
  assert.deepEqual(gateway.explain.items, receipt.items);
  assert.ok(gateway.prompt.includes(box.patch.replace("可供后续参考", "仅供本轮参考")));
  env.MEMORY_FILTER_MAX_OUTPUT = "1";
  assert.doesNotMatch((await automatic(query)).patch, /记忆大师/);
  env.MEMORY_FILTER_MAX_OUTPUT = "0";
  assert.equal((await automatic(query)).patch, "");
});

test("automatic REST ignores visible cards, code-only turns and the caller's requested read spaces", async () => {
  const content = "记忆大师是她的朋友。";
  insertMemory("note", content);
  insertMemory("other", "记忆大师写过书。", "private");
  const box = await automatic(masterQuery, { history: [{ role: "assistant", content }], readNamespaces: ["private"] });
  assert.equal(box.patch, "");
  assert.equal(autoReceipt(box.recall_id).decisions[0].reason, "already_visible");
  assert.deepEqual(autoReceipt(box.recall_id).read_namespaces, ["partner-a"]);
  assert.equal((await automatic("```js\nconst s = '记忆大师'\n```")).patch, "");
  assert.equal(sqlite.prepare("SELECT * FROM messages").get(), undefined);
  await automatic(masterQuery, { identity: "private" }, "owner-key", 403);
  await automatic(masterQuery, { namespace: "private" }, "owner-key", 409);
  await automatic(masterQuery, { history: [{ role: "system", content }] }, "owner-key", 400);
  env.MEMORY_MCP_API_KEY = "memory-only";
  await automatic(masterQuery, {}, "memory-only", 409);
  await automatic(masterQuery, { namespace: "default", identity: "partner" }, "memory-only", 403);
  assert.equal((await automatic(masterQuery, { namespace: "default", readNamespaces: ["partner-a"] }, "memory-only")).patch, "");
});

test("automatic REST honors the configured read list and identity character limit", async () => {
  insertMemory("note", "记忆大师是她的朋友。", "shared");
  const setup = (readNamespaces: string[]) => {
    const config = makeConfig();
    env.GATEWAY_CONFIG = JSON.stringify({ ...config, identities: [{ ...config.identities[0], readNamespaces, maxMemoryChars: 256 }] });
  };
  setup([]);
  assert.equal((await automatic(masterQuery)).patch, "");
  setup(["shared"]);
  const result = await automatic(masterQuery);
  assert.match(result.patch, /记忆大师/);
  assert.deepEqual(autoReceipt(result.recall_id).read_namespaces, ["shared"]);
  sqlite.prepare("UPDATE memories SET content=? WHERE id='note'").run(`记忆大师说自己${"很忙".repeat(130)}。`);
  assert.equal((await automatic(masterQuery)).patch, "");
});

test("automatic REST uses ordinary gateway lexical fallback on reranker failure", async () => {
  env.AI.run = async () => { throw new Error("offline"); };
  insertMemory("one", "记忆大师写过书。");
  insertMemory("two", "茶艺大师住在山上。");
  const query = "聊聊茶艺大师和记忆大师";
  // Compare from the same injection history. The first delivery otherwise
  // changes the nomination order of these two equally ranked cards.
  sqlite.exec("SAVEPOINT before_box");
  const box = await automatic(query);
  const receipt = autoReceipt(box.recall_id);
  assert.equal(receipt.selection.status, "lexical");
  assert.equal(receipt.items.length, 1);
  assert.equal(receipt.decisions[0].reason, "lexical_fallback_selected");
  sqlite.exec("ROLLBACK TO before_box; RELEASE before_box");
  const gateway = await callGateway({ messages: [{ role: "user", content: query }] });
  assert.deepEqual(gateway.explain.items, receipt.items);
});

test("automatic mode falls back to the legacy search with v2 off", async () => {
  env.MEMORY_LIFECYCLE_ENABLED = "false";
  insertMemory("note", "记忆大师是她的朋友。");
  const auto = await automatic("记忆大师", { identity: "partner", history: [] }) as any;
  assert.equal(auto.patch, undefined);
  assert.deepEqual(auto.data.map((hit: any) => hit.id), ["note"]);
  const hits = await explicitRecall("rest", "记忆大师");
  assert.deepEqual(hits.map(hit => hit.id), ["note"]);
});

test("an automatic recall counts as injected only when its exchange is ingested", async () => {
  insertMemory("note", "记忆大师是她的朋友。");
  mockRerank(0.6);
  const box = await automatic(masterQuery, { identity: "partner" });
  assert.match(box.patch, /记忆大师/);
  // The box may still fail: nothing counts yet, and an ingest without recall_id changes nothing.
  assert.deepEqual(injected(), []);
  await ingest({});
  assert.deepEqual(injected(), []);
  // Unknown ids and receipts outside the ingest's own space are ignored without failing it.
  await ingest({ recall_id: "rcl_unknown" });
  await ingest({ namespace: "private", recall_id: box.recall_id });
  env.IM_API_KEY = "im-key";
  await ingest({ recall_id: box.recall_id }, "im-key");
  assert.deepEqual(injected(), []);
  await ingest({ recall_id: box.recall_id });
  await ingest({ recall_id: box.recall_id });
  assert.deepEqual(injected(), [`note@${box.recall_id}`]);
  assert.equal((sqlite.prepare("SELECT injection_count FROM memories WHERE id='note'").get() as any).injection_count, 1);
});
