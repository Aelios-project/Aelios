import { strict as assert } from "node:assert";
import { beforeEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import worker from "../src/index";
import { invalidateSettingsCache } from "../src/gateway/config";

(crypto.subtle as any).timingSafeEqual = (a: Uint8Array, b: Uint8Array) => timingSafeEqual(a, b);

let sqlite: DatabaseSync;
let env: any;
let ctx: any;
let pending: Promise<unknown>[];
let upstream: any[];

beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync("migrations").filter((f: string) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(`migrations/${file}`, "utf8"));
  }
  const db = {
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
    async batch(statements: any[]) { const out = []; for (const s of statements) out.push(await s.run()); return out; }
  };
  invalidateSettingsCache();
  pending = [];
  upstream = [];
  ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); } };
  env = {
    DB: db,
    CHATBOX_API_KEY: "owner-key",
    CLOUDFLARE_API_TOKEN: "cf-token",
    GATEWAY_CONFIG: JSON.stringify({ version: 3, upstream: { address: "https://upstream.test/ai/v1" },
      identities: [{ slug: "partner", namespace: "partner-a", keys: ["CHATBOX_API_KEY"], models: ["partner"] }] }),
    AI: {
      async run(model: string, data: any) {
        if (!model.includes("reranker")) throw new Error("embedding unavailable in test");
        return { response: data.contexts.map((c: any, id: number) => ({ id, score: c.text.includes("演唱会") ? 0.6 : 0.02 })) };
      }
    },
    MEMORY_QUEUE: { async send() {} }
  };
  globalThis.fetch = async (_url: any, init: any) => {
    upstream.push(JSON.parse(init?.body as string));
    return Response.json({ model: "actual", choices: [{ index: 0, message: { content: "好呀。" }, finish_reason: "stop" }] });
  };
  const fillers = ["她喜欢喝桂花乌龙", "周末去公园散步了", "她最近在学吉他", "她讨厌下雨天出门", "周三晚上吃了火锅"];
  const insert = sqlite.prepare(
    `INSERT INTO memories (id, namespace, type, content, importance, confidence, status, created_at, updated_at)
     VALUES (?, 'partner-a', 'fact', ?, 0.5, 0.9, 'active', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z')`);
  fillers.forEach((content, i) => { insert.run(`f${i}`, content); });
  insert.run("concert", "周杰伦演唱会那天下雨了，她淋湿了。");
});

async function post(path: string, body: unknown) {
  const response = await worker.fetch(new Request(`https://aelios.test${path}`, {
    method: "POST",
    headers: { authorization: "Bearer owner-key", "content-type": "application/json" },
    body: JSON.stringify(body)
  }), env, ctx);
  const text = await response.text();
  await Promise.all(pending);
  assert.equal(response.status, 200, text);
  return text;
}

const lastReceipt = () => JSON.parse((sqlite.prepare(
  "SELECT payload_json FROM memory_events WHERE event_type='recall_explain' ORDER BY rowid DESC LIMIT 1"
).get() as { payload_json: string }).payload_json);

const said = (text: string) => ({ role: "user", content: text });
const followUp = [said("[12-18 周五 21:03] 上周去看了周杰伦的演唱会"), { role: "assistant", content: "哇，好玩吗" },
  said("[12-18 周五 21:05] 那后来呢")];

test("a follow-up recalls from the stamped earlier turn on the gateway, the hook and automatic REST", async () => {
  await post("/partner/v1/chat/completions", { model: "partner", messages: followUp });
  const prompt = upstream[0].messages.map((m: any) => m.content).join("\n");
  assert.match(prompt, /演唱会那天下雨/);
  // Only the lookup leaves the stamp out: the model and the archive get her message as sent.
  assert.equal(upstream[0].messages[0].content, followUp[0].content);
  assert.ok(sqlite.prepare("SELECT 1 FROM messages WHERE content LIKE '[12-18 周五 21:05] 那后来呢%'").get());
  assert.equal(lastReceipt().query, "那后来呢");

  const hook = JSON.parse(await post("/v1/hook/recall", { protocol: "chat", model: "partner", identity: "partner",
    body: { messages: followUp }, record: false }));
  assert.match(hook.patch, /演唱会那天下雨/);

  const auto = JSON.parse(await post("/v1/memory/recall", { mode: "auto", identity: "partner", namespace: "partner-a",
    query: followUp[2].content, history: followUp.slice(0, 2) }));
  assert.match(auto.patch, /演唱会那天下雨/);
});

test("only a leading Resident stamp is left out of the lookup", async () => {
  for (const [text, query] of [
    ["[图片] 那后来呢", "[图片] 那后来呢"],
    ["[语音] 那后来呢", "[语音] 那后来呢"],
    ["[2026-12-18 周五 21:05] 那后来呢", "[2026-12-18 周五 21:05] 那后来呢"],
    ["[12-18 21:05] 那后来呢", "[12-18 21:05] 那后来呢"],
    ["那后来呢 [12-18 周五 21:05]", "那后来呢 [12-18 周五 21:05]"],
    ["[12-18 周五 21:05] [图片] 那后来呢", "[图片] 那后来呢"]
  ]) {
    await post("/partner/v1/chat/completions", { model: "partner", messages: [said(text)] });
    assert.equal(lastReceipt().query, query, text);
  }
});

test("a message that is only a stamp recalls nothing and still reaches the model", async () => {
  const before = sqlite.prepare("SELECT count(*) AS n FROM memory_events WHERE event_type='recall_explain'").get() as { n: number };
  await post("/partner/v1/chat/completions", { model: "partner", messages: [said("[12-18 周五 21:05]")] });
  assert.equal(upstream.length, 1);
  assert.equal(upstream[0].messages.at(-1).content, "[12-18 周五 21:05]");
  const after = sqlite.prepare("SELECT count(*) AS n FROM memory_events WHERE event_type='recall_explain'").get() as { n: number };
  assert.equal(after.n, before.n);
  const auto = JSON.parse(await post("/v1/memory/recall", { mode: "auto", identity: "partner", namespace: "partner-a",
    query: "[12-18 周五 21:05]" }));
  assert.equal(auto.patch, "");
});
