import { strict as assert } from "node:assert";
import { test } from "node:test";
import { upsertMemoryByFactKey } from "../src/db/v2/memories";
import { insertMemoryRelation } from "../src/db/v2/relations";
import { type ExpandableHit, expandRecallByRelations, expansionSeeds, isRelationExpansionEnabled } from "../src/memory/relations";
import { buildLocalWorld, EVAL_NAMESPACE } from "../scripts/eval/recall/harness";

test("relation expansion is on unless switched off", () => {
  assert.equal(isRelationExpansionEnabled({} as never), true);
  assert.equal(isRelationExpansionEnabled({ RELATION_EXPANSION: "" } as never), true);
  assert.equal(isRelationExpansionEnabled({ RELATION_EXPANSION: "false" } as never), false);
  assert.equal(isRelationExpansionEnabled({ RELATION_EXPANSION: "off" } as never), false);
  assert.equal(isRelationExpansionEnabled({ RELATION_EXPANSION: "true" } as never), true);
});

test("only hits close to the best one expand, at most three", () => {
  const hit = (id: string, raw: number) => ({ id, score: raw * 0.5, raw_score: raw });
  assert.deepEqual(
    expansionSeeds([hit("a", 0.9), hit("b", 0.4), hit("c", 0.8), hit("d", 0.75), hit("e", 0.74)]).map((h) => h.id),
    ["a", "c", "d"]
  );
  assert.deepEqual(expansionSeeds([{ id: "x", score: 0.3 }]).map((h) => h.id), ["x"]);
  assert.deepEqual(expansionSeeds([]), []);
});

test("a weak hit's neighbours stay out, a strong hit's come in with an inherited raw score", async () => {
  const w = await buildLocalWorld({ now: "2026-11-25T12:00:00.000Z", memories: [], relations: [], cases: [] });
  try {
    const add = async (key: string, content: string) =>
      (await upsertMemoryByFactKey(w.env, { namespace: EVAL_NAMESPACE, factKey: `t:${key}`, content })).id;
    const strong = await add("strong", "朵朵生日要订蛋糕。");
    const allergy = await add("allergy", "朵朵对芒果过敏。");
    const weak = await add("weak", "阿哲喜欢手冲咖啡。");
    const noise = await add("noise", "阿哲生日在三月。");
    await insertMemoryRelation(w.env.DB, { srcId: strong, dstId: allergy, relType: "same_thread", weight: 1, createdBy: "dream" });
    await insertMemoryRelation(w.env.DB, { srcId: weak, dstId: noise, relType: "same_thread", weight: 1, createdBy: "dream" });
    const seed = (id: string, raw: number): ExpandableHit => ({
      id, content: "", type: "fact", score: raw, raw_score: raw, source_layer: "memory", source: "dream", backed: true, kind: "memory"
    });
    const hits = await expandRecallByRelations(w.env, {
      namespace: EVAL_NAMESPACE,
      seedHits: [seed(strong, 0.9), seed(weak, 0.3)],
      topK: 5
    });
    const byId = new Map(hits.map((h) => [h.id, h]));
    assert.ok(byId.has(allergy));
    assert.ok(!byId.has(noise));
    assert.equal(byId.get(allergy)?.relation?.via_id, strong);
    assert.ok(Math.abs((byId.get(allergy)?.raw_score ?? 0) - 0.54) < 1e-9);
  } finally {
    w.close();
  }
});
