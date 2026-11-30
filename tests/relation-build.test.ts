import assert from "node:assert/strict";
import test from "node:test";
import { runRelationBuildPhase } from "../src/memory/relations";
import { sqliteFixture } from "./support/sqlite";

const DAY = { namespace: "default", startIso: "2026-11-29T00:00:00.000Z", endIso: "2026-11-30T00:00:00.000Z" };

function seedMemories(sqlite: any, count: number) {
  for (let i = 0; i < count; i++) {
    sqlite.prepare("INSERT INTO memories(id,namespace,type,content,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
      .run(`m${i}`, "default", "note", `memory ${i}`, "active", "2026-11-29T01:00:00.000Z", `2026-11-29T${String(1 + (i % 20)).padStart(2, "0")}:00:00.000Z`);
  }
}

/** Every memory's nearest neighbors are the two memories next to it. */
function fakeEnv(db: D1Database, count: number, judge: (input: any) => unknown) {
  let running = 0;
  const stats = { clefCalls: 0, peak: 0, modelCalls: 0 };
  const env: any = {
    DB: db,
    EMBEDDING_MODEL: "workers-ai/@cf/baai/bge-m3",
    AI: {
      async run(model: string, input: any) {
        if (model === "@cf/baai/bge-m3") return { data: [[Number(String(input.text[0]).split(" ")[1])]] };
        assert.equal(model, "@cf/cloudflare/clef");
        stats.clefCalls++;
        running++;
        stats.peak = Math.max(stats.peak, running);
        await new Promise(resolve => setTimeout(resolve, 5));
        running--;
        return { answers: judge(input) };
      },
      gateway() { stats.modelCalls++; throw new Error("the dream model must not be asked"); }
    },
    VECTORIZE: {
      async query(vector: number[]) {
        const i = vector[0];
        return { matches: [i - 1, i + 1].filter(n => n >= 0 && n < count)
          .map(n => ({ id: `mem_m${n}`, score: 0.9, metadata: { ref_id: `m${n}` } })) };
      }
    }
  };
  return { env, stats };
}

test("relations are judged by Clef, five memories at a time, and only confident choices are linked", async (t) => {
  const { sqlite, db } = sqliteFixture(t);
  seedMemories(sqlite, 12);
  const { env, stats } = fakeEnv(db, 12, (input) => {
    assert.deepEqual(Object.keys(input.questions), input.state.neighbors.map((_: string, i: number) => `rel_${i}`));
    assert.equal(input.questions.rel_0.type, "choice");
    // The first neighbor is the same thread; the second only shares a topic, or is a weak guess.
    return {
      rel_0: { type: "choice", choice: "same_thread", probabilities: { same_thread: 0.8, none: 0.2 } },
      rel_1: { type: "choice", choice: "supports", probabilities: { supports: 0.4, none: 0.35 } }
    };
  });
  const result = await runRelationBuildPhase(env, DAY);
  assert.equal(result.judged, 12);
  assert.equal(stats.clefCalls, 12);
  assert.equal(stats.peak, 5);
  assert.equal(stats.modelCalls, 0);
  const rows = sqlite.prepare("SELECT src_id, rel_type FROM memory_relations").all() as any[];
  assert.ok(rows.length > 0);
  assert.ok(rows.every(row => row.rel_type === "same_thread"));
});

test("at most 50 memories are linked in one night", async (t) => {
  const { sqlite, db } = sqliteFixture(t);
  seedMemories(sqlite, 70);
  const { env, stats } = fakeEnv(db, 70, () => ({}));
  const result = await runRelationBuildPhase(env, DAY);
  assert.equal(result.judged, 50);
  assert.equal(stats.clefCalls, 50);
});
