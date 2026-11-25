import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createMemoryCandidate } from "../src/db/v2/candidates";
import { supersedeMemory, upsertMemoryByFactKey } from "../src/db/v2/memories";
import { approveCandidate } from "../src/memory/candidateApproval";
import { runRecall } from "../src/memory/v2/recall";
import { normalizeValidityDate, parseAsOfRange, validityLabel } from "../src/memory/validity";
import { buildLocalWorld, EVAL_NAMESPACE } from "../scripts/eval/recall/harness";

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
    const id = await approveCandidate(w.env, EVAL_NAMESPACE, candidate, [], []);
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
