import { strict as assert } from "node:assert";
import { test } from "node:test";
import { type Dataset, runRemote } from "../scripts/eval/recall/harness";
import { KEY_PROFILES } from "../src/config/keyProfiles";
import type { KeyProfile } from "../src/types";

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

// The real REST handlers on a local D1, with the key's config switchable between requests.
async function realAelios(lifecycleEnabled = true) {
  const { handleCreateMemory, handleDeleteMemory, handleListMemories } = await import("../src/api/memories/crud");
  const { handleRecallMemories } = await import("../src/api/memories/retrieval");
  const { buildLocalWorld } = await import("../scripts/eval/recall/harness");
  const world = await buildLocalWorld(
    { now: "2026-11-25T12:00:00.000Z", memories: [], relations: [], cases: [] },
    { MEMORY_LIFECYCLE_ENABLED: String(lifecycleEnabled) }
  );
  const owner: KeyProfile = { ...KEY_PROFILES.chatbox, chooseNamespace: true };
  const bound: KeyProfile = { ...KEY_PROFILES.im, chooseNamespace: false };
  const state = { profile: owner, responses: [] as Array<[string, number]> };
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const request = new Request(String(input), init);
    const url = new URL(request.url);
    let response: Response;
    if (request.method === "GET" && url.pathname === "/v1/memories") response = await handleListMemories(request, world.env, state.profile);
    else if (request.method === "POST" && url.pathname === "/v1/memories") response = await handleCreateMemory(request, world.env, state.profile);
    else if (request.method === "DELETE" && url.pathname.startsWith("/v1/memories/")) {
      response = await handleDeleteMemory(request, world.env, state.profile, decodeURIComponent(url.pathname.slice(13)));
    } else if (request.method === "POST" && url.pathname === "/v1/memory/recall") {
      response = await handleRecallMemories(request, world.env, state.profile);
    } else response = new Response("{}", { status: 404 });
    state.responses.push([`${request.method} ${url.pathname}`, response.status]);
    return response;
  }) as typeof fetch;
  const active = async (namespace: string) =>
    (await world.env.DB.prepare("SELECT COUNT(*) AS n FROM memories WHERE namespace = ? AND status = 'active'").bind(namespace).first<{ n: number }>())?.n ?? 0;
  return { world, state, owner, bound, fetchImpl, active };
}

test("a write that would land in a key's own namespace is refused by the server before it is stored", async () => {
  const real = await realAelios();
  try {
    // The check passes with the owner config, then the key turns out to be bound for the writes.
    const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "POST") real.state.profile = real.bound;
      return real.fetchImpl(input, init);
    }) as typeof fetch;
    const logs: string[] = [];
    await assert.rejects(
      runRemote(dataset, { ...base, namespace: "eval-recall-5", keep: true, fetchImpl, log: (line) => logs.push(line) }),
      /HTTP 409/
    );
    assert.equal(await real.active("default"), 0);
    assert.equal(await real.active("eval-recall-5"), 0);
    assert.ok(!logs.some((line) => /deleted [1-9]/.test(line)), logs.join("\n"));
  } finally {
    real.world.close();
  }
});

test("remote eval refuses recall if the key loses access to the evaluation namespace", async () => {
  for (const lifecycleEnabled of [true, false]) {
    const real = await realAelios(lifecycleEnabled);
    try {
      const namespace = "eval-recall-read";
      const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
        const isRecall = new URL(String(input)).pathname === "/v1/memory/recall";
        real.state.profile = isRecall ? real.bound : real.owner;
        return real.fetchImpl(input, init);
      }) as typeof fetch;
      await assert.rejects(
        runRemote(dataset, { ...base, namespace, fetchImpl }),
        /POST \/v1\/memory\/recall → HTTP 409/
      );
      assert.equal(await real.active(namespace), 0);
      assert.equal(await real.active("default"), 0);
    } finally {
      real.world.close();
    }
  }
});

test("cleanup deletes in the namespace each write landed in, and counts only real deletions", async () => {
  const real = await realAelios();
  try {
    const logs: string[] = [];
    // The record was written; then the key loses access before cleanup, so the delete is refused.
    const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === "DELETE") real.state.profile = real.bound;
      return real.fetchImpl(input, init);
    }) as typeof fetch;
    await assert.rejects(
      runRemote(dataset, { ...base, namespace: "eval-recall-6", fetchImpl, log: (line) => logs.push(line) }),
      /cleanup left 1 eval memories behind/
    );
    assert.ok(logs.includes("deleted 0 of 1 eval memories"), logs.join("\n"));
    assert.equal(await real.active("eval-recall-6"), 1);
    assert.equal(await real.active("default"), 0);

    real.state.profile = real.owner;
    const results = await runRemote(dataset, { ...base, namespace: "eval-recall-7", fetchImpl: real.fetchImpl, log: () => {} });
    assert.equal(results.length, 1);
    assert.equal(await real.active("eval-recall-7"), 0);
  } finally {
    real.world.close();
  }
});

test("without the header a bound key still falls back to its own namespace, as before", async () => {
  const real = await realAelios();
  try {
    const { handleCreateMemory } = await import("../src/api/memories/crud");
    const request = new Request("https://aelios.example/v1/memories", {
      method: "POST",
      body: JSON.stringify({ namespace: "elsewhere", fact_key: "t:x", content: "回退写入" })
    });
    const response = await handleCreateMemory(request, real.world.env, real.bound);
    assert.equal(response.status, 201);
    assert.equal(await real.active("default"), 1);
  } finally {
    real.world.close();
  }
});
