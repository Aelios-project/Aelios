import { strict as assert } from "node:assert";
import { beforeEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import worker from "../src/index";
import { invalidateSettingsCache } from "../src/gateway/config";
import {
  findLexicalAnchorTerms,
  isRareDocFreq,
  LEXICAL_ANCHOR_MAX_DOC_FREQ,
  LEXICAL_ANCHOR_MAX_DOC_RATIO,
  LEXICAL_ANCHOR_MIN_TOTAL_FOR_RATIO,
  pruneSubsumedTerms
} from "../src/memory/lexicalAnchor";
import { extractAnchorCandidates, tokenizeQuery } from "../src/memory/queryShape";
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
    "SELECT payload_json FROM memory_events WHERE event_type = 'recall_explain' ORDER BY created_at DESC LIMIT 1"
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
  // Short 2-char CJK words require >= 5 active memories before DF rarity applies.
  assert.equal(isRareDocFreq(1, 1, "下雨"), false);
  assert.equal(isRareDocFreq(1, 4, "下雨"), false);
  assert.equal(isRareDocFreq(1, 5, "耿鬼"), true);
  assert.equal(isRareDocFreq(1, 1, "记忆大师"), true);
  assert.equal(isRareDocFreq(1, 1, "ABC"), true);
});

test("pruneSubsumedTerms keeps longest rare phrase while preserving separate glossary terms", () => {
  assert.deepEqual(
    pruneSubsumedTerms(["记忆大师", "记忆大", "忆大师", "记忆", "大师"], []),
    ["记忆大师"]
  );
  assert.deepEqual(
    pruneSubsumedTerms(["记忆大师", "大师"], ["大师"]),
    ["记忆大师", "大师"]
  );
});

test("tokenizeQuery preserves priority proper nouns and tail words within 12 tokens", () => {
  const longChinese = "今天早上出门买菜做了饭收拾屋子洗衣服晾衣服拖地擦桌子刚刚坐下来突然想到记忆大师";
  const withPriority = tokenizeQuery(longChinese, ["记忆大师"]);
  assert.ok(withPriority.length <= 12);
  assert.equal(withPriority[0], "记忆大师");

  const longWords = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu 记忆大师";
  const tailKept = tokenizeQuery(longWords);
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

  const rare = await findLexicalAnchorTerms(db, {
    namespace: "partner-a",
    query: "刚刚突然想到记忆大师",
    glossaryRows: []
  });
  assert.deepEqual(rare, ["记忆大师"]);

  const common = await findLexicalAnchorTerms(db, {
    namespace: "partner-a",
    query: "老公今天忙吗",
    glossaryRows: []
  });
  assert.deepEqual(common, []);

  // Even when registered in glossary, a high-frequency term or alias qualifies directly.
  insertGlossary("g1", "老公", "就是你", ["大猪蹄子"]);
  const glossaryRow = sqlite.prepare("SELECT * FROM glossary WHERE id = 'g1'").get() as any;
  assert.deepEqual(
    await findLexicalAnchorTerms(db, { namespace: "partner-a", query: "大猪蹄子在干嘛", glossaryRows: [glossaryRow] }),
    ["大猪蹄子"]
  );
  assert.deepEqual(
    await findLexicalAnchorTerms(db, { namespace: "partner-a", query: "老公今天忙吗", glossaryRows: [glossaryRow] }),
    ["老公"]
  );
});

test("anchors survive MAX_CANDIDATES=16 cutoff and low rerank scores in association mode", async () => {
  const entries = Array.from({ length: 24 }, (_, i) => ({
    kind: "note",
    id: `m${i}`,
    namespace: "partner-a",
    content: i === 22 ? "记忆大师是个很温柔的人。" : `普通记录第${i}条。`,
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
            score: c.text.includes("猫") ? 0.92 : c.text.includes("咖啡") ? 0.85 : 0.04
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
  assert.deepEqual(both.entries.map(e => e.id), ["m2", "m0"]);
  assert.equal(both.decisions.find(d => d.id === "m2")?.reason, "lexical_anchor_selected");
  assert.equal(both.decisions.find(d => d.id === "m2")?.anchor_term, "记忆大师");
  assert.equal(both.decisions.find(d => d.id === "m0")?.reason, "rerank_selected");
  assert.equal(both.decisions.find(d => d.id === "m1")?.reason, "item_budget");

  const one = await selectRecall(envScores, { ...i, maxItems: 1 });
  assert.deepEqual(one.entries.map(e => e.id), ["m2"]);
  assert.equal(one.decisions.find(d => d.id === "m0")?.reason, "item_budget");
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

test("glossary alias hit stays anchored and reranker failure still reports lexical_anchor_selected", async () => {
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
  assert.equal(failed.decisions[0].reason, "lexical_anchor_selected");
  assert.equal(failed.decisions[0].anchor_term, "大师兄");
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
