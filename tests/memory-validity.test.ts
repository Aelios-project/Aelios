import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createMemoryCandidate } from "../src/db/v2/candidates";
import { bindWriteCursor } from "../src/db/retention";
import { restoreMemory, supersedeMemory, upsertMemoryByFactKey } from "../src/db/v2/memories";
import { insertMemoryRelation } from "../src/db/v2/relations";
import { expandRecallByRelations, type ExpandableHit } from "../src/memory/relations";
import { approveCandidate } from "../src/memory/candidateApproval";
import { searchMemoriesByText } from "../src/db/memories";
import { runMemoryRetention } from "../src/memory/retention";
import { runRecall } from "../src/memory/v2/recall";
import { applyValidityToNeighbors, normalizeValidityDate, parseAsOfRange, validityLabel } from "../src/memory/validity";
import { buildLocalWorld, EVAL_NAMESPACE, loadDataset } from "../scripts/eval/recall/harness";

const NOW = Date.parse("2026-11-25T12:00:00.000Z");
const day = (text: string) => Date.parse(`${text}T00:00:00.000Z`);

test("validity dates are normalized, and anything unreadable is dropped", () => {
  assert.equal(normalizeValidityDate("2026-12-01"), "2026-12-01");
  assert.equal(normalizeValidityDate("2026-3"), "2026-03-01");
  assert.equal(normalizeValidityDate("2026"), "2026-01-01");
  assert.equal(normalizeValidityDate("2026-12-01T08:00:00+08:00"), "2026-12-01T00:00:00.000Z");
  assert.equal(normalizeValidityDate("2026-02-30"), null);
  assert.equal(normalizeValidityDate("next month"), null);
  assert.equal(normalizeValidityDate(""), null);
  assert.equal(normalizeValidityDate(42), null);
});

test("the cutoff excludes a temporary memory immediately, and nightly archives it for history", async () => {
  const w = await world();
  try {
    const validUntil = "2026-11-25T12:00:00.000Z";
    const { id } = await upsertMemoryByFactKey(w.env, {
      namespace: EVAL_NAMESPACE, factKey: "library:temporary-room", type: "fact",
      content: "市图书馆整修期间，周三的绘画课在西馆。", validUntil
    });
    const ask = async (now: string, include_history = false) => (await runRecall(w.env, {
      namespace: EVAL_NAMESPACE, query: "周三的绘画课", now, include_history
    })).hits.find(hit => hit.id === id);
    assert.ok(await ask("2026-11-25T11:59:59.999Z"));
    assert.equal(await ask(validUntil), undefined);

    await bindWriteCursor(w.env.DB, `retention:${EVAL_NAMESPACE}`, new Date().toISOString()).run();
    await runMemoryRetention(w.env, EVAL_NAMESPACE, { nightly: true });
    const stored = await w.env.DB.prepare(`SELECT m.status, lc.review_reason FROM memories m
      JOIN memory_lifecycle lc ON lc.memory_id=m.id WHERE m.id=?`).bind(id).first();
    assert.deepEqual({ ...stored }, { status: "archived", review_reason: "valid_until_elapsed" });
    assert.equal(await ask(validUntil), undefined);
    assert.equal((await ask(validUntil, true))?.validity?.status, "ended");
    assert.equal(await restoreMemory(w.env, { namespace: EVAL_NAMESPACE, id }), true);
    assert.ok(await ask("2026-11-25T11:59:59.999Z"));
    assert.equal(await ask(validUntil), undefined);
  } finally {
    w.close();
  }
});

test("the time a question asks about is read from common wordings", () => {
  assert.deepEqual(parseAsOfRange("2025年底我住在哪", NOW), { lo: day("2025-11-01"), hi: day("2026-01-01") });
  assert.deepEqual(parseAsOfRange("2026年3月在干嘛", NOW), { lo: day("2026-03-01"), hi: day("2026-04-01") });
  assert.deepEqual(parseAsOfRange("去年10月去了哪", NOW), { lo: day("2025-10-01"), hi: day("2025-11-01") });
  assert.deepEqual(parseAsOfRange("下个月我在哪个部门", NOW), { lo: day("2026-12-01"), hi: day("2027-01-01") });
  assert.deepEqual(parseAsOfRange("12月3日那天", NOW), { lo: day("2025-12-03"), hi: day("2025-12-04") });
  assert.deepEqual(parseAsOfRange("3月份每周二干什么", NOW), { lo: day("2026-03-01"), hi: day("2026-04-01") });
  assert.equal(parseAsOfRange("我现在住在哪", NOW), null);
  assert.equal(parseAsOfRange("我每周二晚上干什么", NOW), null);
});

test("labels tell the model when a fact held", () => {
  assert.equal(validityLabel(undefined), "");
  assert.equal(validityLabel({ valid_from: "2026-12-01", valid_until: null, status: "upcoming" }), "[2026-12-01 起] ");
  assert.equal(
    validityLabel({ valid_from: "2026-02-20", valid_until: "2026-06-01", status: "ended" }),
    "[2026-02-20 至 2026-06-01，已不成立] "
  );
  assert.equal(validityLabel({ valid_from: "2026-03-01", valid_until: null, status: "current" }), "");
});

async function world() {
  return buildLocalWorld({ now: "2026-11-25T12:00:00.000Z", memories: [], relations: [], cases: [] });
}

async function lifecycle(env: { DB: D1Database }, id: string) {
  const row = await env.DB.prepare("SELECT valid_as_of, valid_until FROM memory_lifecycle WHERE memory_id = ?")
    .bind(id)
    .first<{ valid_as_of: string | null; valid_until: string | null }>();
  return row && { ...row };
}

test("a replacement that says when it starts closes the old version's window", async () => {
  const w = await world();
  try {
    const old = await upsertMemoryByFactKey(w.env, { namespace: EVAL_NAMESPACE, factKey: "user:dept", content: "你在研究部门。" });
    const next = await supersedeMemory(w.env, {
      namespace: EVAL_NAMESPACE, oldId: old.id, newContent: "你12月起调到市场部门。", validAsOf: "2026-12-01"
    });
    assert.deepEqual(await lifecycle(w.env, old.id), { valid_as_of: null, valid_until: "2026-12-01" });
    assert.deepEqual(await lifecycle(w.env, next.newId), { valid_as_of: "2026-12-01", valid_until: null });

    const undated = await upsertMemoryByFactKey(w.env, { namespace: EVAL_NAMESPACE, factKey: "user:phone", content: "你用 iPhone 13。" });
    await supersedeMemory(w.env, { namespace: EVAL_NAMESPACE, oldId: undated.id, newContent: "你换了 iPhone 17。" });
    assert.deepEqual(await lifecycle(w.env, undated.id), { valid_as_of: null, valid_until: null });
  } finally {
    w.close();
  }
});

test("an in-place rewrite keeps the old window with the old text", async () => {
  const w = await world();
  try {
    const first = await upsertMemoryByFactKey(w.env, {
      namespace: EVAL_NAMESPACE, factKey: "user:course", content: "你在上日语网课。", validAsOf: "2026-02-20", validUntil: "2026-06-01"
    });
    await upsertMemoryByFactKey(w.env, { namespace: EVAL_NAMESPACE, factKey: "user:course", content: "你在上陶艺课。", validAsOf: "2026-06-10" });
    const revision = { ...(await w.env.DB.prepare("SELECT content, valid_as_of, valid_until FROM memory_revisions WHERE memory_id = ?")
      .bind(first.id)
      .first()) };
    assert.deepEqual(revision, { content: "你在上日语网课。", valid_as_of: "2026-02-20", valid_until: "2026-06-01" });
    assert.deepEqual(await lifecycle(w.env, first.id), { valid_as_of: "2026-06-10", valid_until: null });
  } finally {
    w.close();
  }
});

test("an approved candidate carries its validity window onto the memory", async () => {
  const w = await world();
  try {
    const candidate = await createMemoryCandidate(w.env.DB, {
      namespace: EVAL_NAMESPACE, type: "fact", content: "你11月18日到12月5日在深圳出差。", factKey: "user:trip-sz",
      validFrom: "2026-11-18", validUntil: "2026-12-06"
    });
    const id = await approveCandidate(w.env, EVAL_NAMESPACE, candidate, [], [], "judge", undefined, { approval: "explicit" });
    assert.deepEqual(await lifecycle(w.env, id), { valid_as_of: "2026-11-18", valid_until: "2026-12-06" });
  } finally {
    w.close();
  }
});

test("memories without validity dates rank the same with the setting on or off", async () => {
  const w = await world();
  try {
    for (const [key, content] of [["a", "你喜欢喝燕麦拿铁。"], ["b", "你喜欢喝美式咖啡。"], ["c", "阿哲喜欢喝手冲咖啡。"]]) {
      await upsertMemoryByFactKey(w.env, { namespace: EVAL_NAMESPACE, factKey: `user:${key}`, content });
    }
    const ask = (RECALL_VALIDITY: string) => runRecall({ ...w.env, RECALL_VALIDITY }, {
      namespace: EVAL_NAMESPACE, query: "我喜欢喝什么咖啡", skip_inject_mark: true, now: "2026-11-25T12:00:00.000Z"
    });
    const on = await ask("on");
    const off = await ask("off");
    assert.deepEqual(on.hits.map((h) => [h.id, h.score]), off.hits.map((h) => [h.id, h.score]));
    assert.ok(on.hits.every((h) => h.validity === undefined));
  } finally {
    w.close();
  }
});

async function revisions(env: { DB: D1Database }, id: string) {
  const result = await env.DB.prepare("SELECT content, valid_as_of, valid_until FROM memory_revisions WHERE memory_id = ? ORDER BY created_at")
    .bind(id)
    .all();
  return result.results.map((row) => ({ ...row }));
}

test("writing the same fact again without dates keeps its window, and a window change leaves a revision", async () => {
  const w = await world();
  try {
    const write = (dates: { validAsOf?: string; validUntil?: string }) => upsertMemoryByFactKey(w.env, {
      namespace: EVAL_NAMESPACE, factKey: "user:course", content: "你在上日语网课。", ...dates
    });
    const first = await write({ validAsOf: "2026-02-20", validUntil: "2026-06-01" });
    await write({});
    assert.deepEqual(await lifecycle(w.env, first.id), { valid_as_of: "2026-02-20", valid_until: "2026-06-01" });
    assert.deepEqual(await revisions(w.env, first.id), []);

    await write({ validUntil: "2026-07-01" });
    assert.deepEqual(await lifecycle(w.env, first.id), { valid_as_of: "2026-02-20", valid_until: "2026-07-01" });
    assert.deepEqual(await revisions(w.env, first.id), [
      { content: "你在上日语网课。", valid_as_of: "2026-02-20", valid_until: "2026-06-01" }
    ]);
  } finally {
    w.close();
  }
});

test("undoing a replacement reopens the end date it set, and keeps one the old version had itself", async () => {
  const w = await world();
  try {
    const old = await upsertMemoryByFactKey(w.env, { namespace: EVAL_NAMESPACE, factKey: "user:dept", content: "你在研究部门。" });
    const next = await supersedeMemory(w.env, {
      namespace: EVAL_NAMESPACE, oldId: old.id, newContent: "你12月起调到市场部门。", validAsOf: "2026-12-01"
    });
    assert.equal(await restoreMemory(w.env, { namespace: EVAL_NAMESPACE, id: old.id, supersededBy: next.newId }), true);
    assert.deepEqual(await lifecycle(w.env, old.id), { valid_as_of: null, valid_until: null });

    const gym = await upsertMemoryByFactKey(w.env, {
      namespace: EVAL_NAMESPACE, factKey: "user:gym", content: "你在 A 健身房办了年卡。", validUntil: "2026-10-01"
    });
    const moved = await supersedeMemory(w.env, {
      namespace: EVAL_NAMESPACE, oldId: gym.id, newContent: "你换到 B 健身房。", validAsOf: "2026-10-01"
    });
    assert.equal(await restoreMemory(w.env, { namespace: EVAL_NAMESPACE, id: gym.id, supersededBy: moved.newId }), true);
    assert.deepEqual(await lifecycle(w.env, gym.id), { valid_as_of: null, valid_until: "2026-10-01" });
  } finally {
    w.close();
  }
});

test("history backfill keeps to the types asked for", async () => {
  const w = await world();
  try {
    const plan = await upsertMemoryByFactKey(w.env, {
      namespace: EVAL_NAMESPACE, factKey: "user:dali", type: "event", content: "你计划十月去大理旅行。"
    });
    await supersedeMemory(w.env, {
      namespace: EVAL_NAMESPACE, oldId: plan.id, newType: "fact", newContent: "你去过大理旅行，住在洱海边。", validAsOf: "2026-10-05"
    });
    const ask = (types?: string[]) => runRecall(w.env, {
      namespace: EVAL_NAMESPACE, query: "大理旅行", include_history: true, types, skip_inject_mark: true, now: "2026-11-25T12:00:00.000Z"
    });
    assert.ok((await ask()).hits.some((h) => h.id === plan.id), "without a filter the old version comes back");
    const filtered = await ask(["fact"]);
    assert.ok(filtered.hits.length > 0);
    assert.deepEqual(filtered.hits.filter((h) => h.type !== "fact").map((h) => h.type), []);
  } finally {
    w.close();
  }
});

test("relation neighbours keep to the types asked for and carry their validity label", async () => {
  const w = await world();
  try {
    const add = async (key: string, content: string, extra: { type?: string; validUntil?: string } = {}) =>
      (await upsertMemoryByFactKey(w.env, { namespace: EVAL_NAMESPACE, factKey: `t:${key}`, content, ...extra })).id;
    const seed = await add("cake", "朵朵生日要订蛋糕。");
    const habit = await add("dance", "朵朵每周六上舞蹈课。", { type: "habit" });
    const ended = await add("class", "朵朵在幼儿园小班。", { validUntil: "2026-09-01" });
    for (const dst of [habit, ended]) {
      await insertMemoryRelation(w.env.DB, { srcId: seed, dstId: dst, relType: "same_thread", weight: 1, createdBy: "dream" });
    }
    const hit: ExpandableHit = {
      id: seed, content: "", type: "fact", score: 0.9, raw_score: 0.9, source_layer: "memory", source: "dream", backed: true, kind: "memory"
    };
    const expand = (includeHistory: boolean) => expandRecallByRelations(w.env, {
      namespace: EVAL_NAMESPACE,
      seedHits: [hit],
      topK: 5,
      types: ["fact"],
      now: NOW,
      includeHistory,
      scoreNeighbors: (neighbors) => applyValidityToNeighbors(w.env, {
        namespace: EVAL_NAMESPACE, hits: neighbors, query: "朵朵生日", now: NOW, pastIntent: false
      })
    });
    assert.ok(!(await expand(false)).some(hit => hit.id === ended));
    const byId = new Map((await expand(true)).map((h) => [h.id, h as ExpandableHit & { validity?: { status: string } }]));
    assert.ok(!byId.has(habit));
    assert.equal(byId.get(ended)?.validity?.status, "ended");
    assert.ok(Math.abs((byId.get(ended)?.score ?? 0) - 0.9 * 0.6 * 0.5) < 1e-9);
  } finally {
    w.close();
  }
});

test("validity is weighed before the pool is cut to k: one answer to 'every Tuesday evening' is the current class", async () => {
  const dataset = loadDataset();
  const w = await buildLocalWorld(dataset);
  try {
    const result = await runRecall(w.env, {
      namespace: EVAL_NAMESPACE, query: "我每周二晚上干什么", k: 1, skip_inject_mark: true, attach_week_blocks: false, now: dataset.now
    });
    assert.deepEqual(result.hits.map((h) => w.keyByContent.get(h.content)), ["pottery"]);
  } finally {
    w.close();
  }
});

test("a wide text search stays under D1's 100 bound parameters and keeps every full-text hit", async () => {
  const w = await world();
  try {
    for (let index = 0; index < 120; index += 1) {
      await upsertMemoryByFactKey(w.env, {
        namespace: EVAL_NAMESPACE, factKey: `t:bean${index}`, content: `第${index}包咖啡豆是在第${index}家店买的。`
      });
    }
    const rows = await searchMemoriesByText(w.env.DB, {
      namespace: EVAL_NAMESPACE, query: "咖啡豆在哪家店买的", tokens: ["咖啡", "啡豆"], types: ["fact"], limit: 100
    });
    assert.equal(rows.length, 100);

    // A question with a time widens recall's pool (k=50 → 100); the text channel must still run.
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args[0]);
    try {
      const result = await runRecall(w.env, {
        namespace: EVAL_NAMESPACE, query: "去年10月咖啡豆在哪家店买的", k: 50, skip_inject_mark: true, attach_week_blocks: false,
        now: "2026-11-25T12:00:00.000Z"
      });
      assert.ok(result.hits.length > 0);
    } finally {
      console.error = original;
    }
    assert.deepEqual(errors.filter((e) => String(e).includes("failed")), []);
  } finally {
    w.close();
  }
});

test("an old end and a new start at the same moment compare as the same time, whatever the format", async () => {
  const w = await world();
  try {
    const first = await upsertMemoryByFactKey(w.env, {
      namespace: EVAL_NAMESPACE, factKey: "user:pass", content: "你办了游泳馆的季卡。",
      validAsOf: "2026-03-01", validUntil: "2026-06-01T00:00:00Z"
    });
    await upsertMemoryByFactKey(w.env, {
      namespace: EVAL_NAMESPACE, factKey: "user:pass", content: "你续了游泳馆的季卡。", validAsOf: "2026-06-01"
    });
    assert.deepEqual(await lifecycle(w.env, first.id), { valid_as_of: "2026-06-01", valid_until: null });
    const result = await runRecall(w.env, {
      namespace: EVAL_NAMESPACE, query: "游泳馆的季卡", skip_inject_mark: true, now: "2026-11-25T12:00:00.000Z"
    });
    const hit = result.hits.find((h) => h.id === first.id);
    assert.ok(hit);
    assert.notEqual(hit.validity?.status, "ended");

    // Writing the same end in the other format is no change: no revision is saved.
    const before = (await revisions(w.env, first.id)).length;
    await upsertMemoryByFactKey(w.env, {
      namespace: EVAL_NAMESPACE, factKey: "user:pass", content: "你续了游泳馆的季卡。", validAsOf: "2026-06-01T00:00:00.000Z"
    });
    assert.equal((await revisions(w.env, first.id)).length, before);
  } finally {
    w.close();
  }
});
