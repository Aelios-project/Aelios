import { strict as assert } from "node:assert";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import worker from "../src/index";
import { lexicalOverlapScore, shapeRecallQuery } from "../src/memory/queryShape";

(crypto.subtle as any).timingSafeEqual = (a: Uint8Array, b: Uint8Array) => timingSafeEqual(a, b);

test("explicit MCP and REST recalls count each delivery as an injection", async () => {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync("migrations").filter((f: string) => f.endsWith(".sql")).sort()) {
    try { sqlite.exec(readFileSync(`migrations/${file}`, "utf8")); }
    catch (error) { if (!String(error).includes("fts5")) throw error; }
  }
  const db = { prepare(sql: string) {
    const statement = sqlite.prepare(sql); let args: any[] = [];
    const api = { bind(...values: any[]) { args = values; return api; },
      async first() { return statement.get(...args) || null; },
      async all() { return { results: statement.all(...args) }; },
      async run() { const r = statement.run(...args); return { meta: { changes: r.changes } }; }
    }; return api;
  }, async batch(statements: any[]) {
    sqlite.exec("BEGIN");
    try { const results = []; for (const statement of statements) results.push(await statement.run()); sqlite.exec("COMMIT"); return results; }
    catch (e) { sqlite.exec("ROLLBACK"); throw e; }
  } };
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); } } as any;
  const env = { DB: db, CHATBOX_API_KEY: "owner-key", MEMORY_LIFECYCLE_ENABLED: "true",
    AI: { async run(model: string, data: any) {
      if (!model.includes("reranker")) throw new Error("embedding unavailable in test");
      return { response: data.contexts.map((c: any, id: number) => ({ id,
        score: lexicalOverlapScore(c.text, shapeRecallQuery({ query: data.query }).lexicalTokens) > 0 ? 0.9 : 0.01 })) };
    } } } as any;
  sqlite.prepare(`INSERT INTO memories (id, namespace, type, content, importance, confidence, created_at, updated_at)
    VALUES ('kettle', 'default', 'world_fact', 'Electric kettle descaling uses citric acid', 1, 1, '2026-09-06', '2026-09-06')`).run();
  const call = (path: string, body: unknown) => worker.fetch(new Request(`https://aelios.test${path}`, { method: "POST",
    headers: { authorization: "Bearer owner-key", "content-type": "application/json" }, body: JSON.stringify(body) }), env, ctx);

  const mcp = await call("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "memory_recall", arguments: { query: "kettle descaling citric acid" } } });
  assert.match(await mcp.text(), /citric acid/);
  const rest = await call("/v1/memory/recall", { query: "kettle descaling citric acid" });
  assert.equal(rest.status, 200);
  await Promise.all(pending);

  assert.equal((sqlite.prepare("SELECT COUNT(*) AS n FROM memory_injection_receipts WHERE memory_id='kettle'").get() as any).n, 2);
  assert.equal((sqlite.prepare("SELECT injection_count FROM memories WHERE id='kettle'").get() as any).injection_count, 2);
  assert.notEqual((sqlite.prepare("SELECT last_injected_at FROM memory_lifecycle WHERE memory_id='kettle'").get() as any).last_injected_at, null);
});
