import { strict as assert } from "node:assert";
import { test } from "node:test";
import { type Dataset, runRemote } from "../scripts/eval/recall/harness";

// A stand-in for a deployed Aelios: memories by namespace, upsert by fact_key, soft delete.
function fakeAelios(options: {
  chooseNamespace: boolean;
  real: Array<{ id: string; fact_key: string; content: string }>;
  reportsNamespace?: boolean;
}) {
  const store = new Map<string, Array<{ id: string; fact_key: string; content: string; deleted?: boolean }>>();
  store.set("real", options.real.map((m) => ({ ...m })));
  const calls: string[] = [];
  let next = 0;
  const resolve = (requested: string | null) => (options.chooseNamespace && requested ? requested : "real");
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (method === "GET" && url.pathname === "/v1/memories") {
      const namespace = resolve(url.searchParams.get("namespace"));
      const rows = (store.get(namespace) ?? []).filter((m) => !m.deleted);
      return reply(200, { data: rows.slice(0, 1), ...(options.reportsNamespace === false ? {} : { namespace }) });
    }
    if (method === "POST" && url.pathname === "/v1/memories") {
      const body = JSON.parse(String(init?.body)) as { namespace: string; fact_key: string; content: string };
      const namespace = resolve(body.namespace);
      const rows = store.get(namespace) ?? [];
      store.set(namespace, rows);
      const existing = rows.find((m) => m.fact_key === body.fact_key && !m.deleted);
      if (existing) {
        existing.content = body.content;
        return reply(200, { data: { id: existing.id, namespace } });
      }
      const row = { id: `new${next++}`, fact_key: body.fact_key, content: body.content };
      rows.push(row);
      return reply(201, { data: { id: row.id, namespace } });
    }
    if (method === "POST" && url.pathname === "/v1/memory/recall") return reply(200, { data: [] });
    if (method === "DELETE" && url.pathname.startsWith("/v1/memories/")) {
      const id = decodeURIComponent(url.pathname.slice("/v1/memories/".length));
      const row = (store.get(resolve(url.searchParams.get("namespace"))) ?? []).find((m) => m.id === id);
      if (!row) return reply(404, { error: "not found" });
      row.deleted = true;
      return reply(200, { ok: true });
    }
    return reply(404, { error: "no route" });
  }) as typeof fetch;
  return { store, calls, fetchImpl };
}

const dataset: Dataset = {
  now: "2026-11-25T12:00:00.000Z",
  memories: [
    { key: "home", at: "2026-01-01T00:00:00.000Z", type: "fact", fact_key: "user:home", content: "你住在杭州。" },
    { key: "home2", at: "2026-02-01T00:00:00.000Z", type: "fact", rewrites: "home", content: "你搬到了上海。" }
  ],
  relations: [],
  cases: [{ id: "c1", category: "extraction", query: "我住在哪", expect: { top: "home2" } }]
} as Dataset;

const base = { baseUrl: "https://aelios.example", apiKey: "k", log: () => {} };

test("remote eval refuses a namespace that is not an eval namespace, before any request", async () => {
  const fake = fakeAelios({ chooseNamespace: true, real: [] });
  await assert.rejects(runRemote(dataset, { ...base, namespace: "real", fetchImpl: fake.fetchImpl }), /eval-recall-/);
  assert.deepEqual(fake.calls, []);
});

test("remote eval stops before writing when the key is tied to a namespace that has memories", async () => {
  const fake = fakeAelios({ chooseNamespace: false, real: [{ id: "m1", fact_key: "eval:user:home", content: "真实记忆" }] });
  await assert.rejects(runRemote(dataset, { ...base, namespace: "eval-recall-1", fetchImpl: fake.fetchImpl }), /cannot choose a namespace/);
  assert.ok(fake.calls.every((call) => call.startsWith("GET ")), fake.calls.join(", "));
  assert.deepEqual(fake.store.get("real"), [{ id: "m1", fact_key: "eval:user:home", content: "真实记忆" }]);
});

test("remote eval refuses a namespace that already has memories", async () => {
  const fake = fakeAelios({ chooseNamespace: true, real: [] });
  fake.store.set("eval-recall-old", [{ id: "x", fact_key: "eval:user:home", content: "上次留下的" }]);
  await assert.rejects(runRemote(dataset, { ...base, namespace: "eval-recall-old", fetchImpl: fake.fetchImpl }), /not empty/);
  assert.ok(fake.calls.every((call) => call.startsWith("GET ")));
});

test("a key tied to an empty namespace is refused before any write, even with --keep", async () => {
  const fake = fakeAelios({ chooseNamespace: false, real: [] });
  await assert.rejects(
    runRemote(dataset, { ...base, namespace: "eval-recall-2", keep: true, fetchImpl: fake.fetchImpl }),
    /cannot choose a namespace \(it reads "real"\)/
  );
  assert.ok(fake.calls.every((call) => call.startsWith("GET ")), fake.calls.join(", "));
  assert.deepEqual(fake.store.get("real"), []);
});

test("a server that does not report the namespace it reads is refused before any write", async () => {
  const fake = fakeAelios({ chooseNamespace: true, real: [], reportsNamespace: false });
  await assert.rejects(runRemote(dataset, { ...base, namespace: "eval-recall-4", fetchImpl: fake.fetchImpl }), /does not report/);
  assert.ok(fake.calls.every((call) => call.startsWith("GET ")));
});

test("remote eval writes run-unique keys and cleans up only its own records", async () => {
  const fake = fakeAelios({ chooseNamespace: true, real: [{ id: "m1", fact_key: "eval:user:home", content: "真实记忆" }] });
  const results = await runRemote(dataset, { ...base, namespace: "eval-recall-3", fetchImpl: fake.fetchImpl });
  assert.equal(results.length, 1);
  const own = fake.store.get("eval-recall-3") ?? [];
  assert.equal(own.length, 1, "the rewrite updated the run's own record");
  assert.match(own[0].fact_key, /^eval:[0-9a-f]{8}:user:home$/);
  assert.equal(own[0].deleted, true);
  assert.deepEqual(fake.store.get("real"), [{ id: "m1", fact_key: "eval:user:home", content: "真实记忆" }]);
});
