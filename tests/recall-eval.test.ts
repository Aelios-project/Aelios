import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadDataset, runLocal, scoreCase } from "../scripts/eval/recall/harness";

// The recall eval (scripts/eval/recall) as a regression gate: every case that passed when
// baseline.json was written must still pass. A change that fixes a case should update the
// baseline (npm run eval:recall -- --write-baseline) in the same commit.
test("recall eval: no case regresses against the baseline", async () => {
  const baseline = JSON.parse(readFileSync("scripts/eval/recall/baseline.json", "utf8")) as {
    k: number;
    cases: Record<string, boolean>;
  };
  const results = await runLocal(loadDataset(), { k: baseline.k });
  const regressed = results.filter((r) => baseline.cases[r.id] === true && !r.pass);
  assert.deepEqual(
    regressed.map((r) => `${r.id}: ${r.reasons.join("; ")} (hits: ${r.hits.join(", ") || "none"})`),
    []
  );
  const unknown = results.filter((r) => !(r.id in baseline.cases)).map((r) => r.id);
  assert.deepEqual(unknown, [], "new cases need a baseline entry (npm run eval:recall -- --write-baseline)");
});

test("recall eval scoring: top, all, none and empty", () => {
  const scored = scoreCase(
    { id: "x", category: "knowledge_update", query: "q", expect: { top: "new", none: ["old"] } },
    ["new", "other"]
  );
  assert.equal(scored.pass, true);
  assert.equal(scored.rr, 1);
  assert.equal(scored.noise, 1);
  const stale = scoreCase(
    { id: "y", category: "knowledge_update", query: "q", expect: { top: "new", none: ["old"] } },
    ["old", "new"]
  );
  assert.equal(stale.pass, false);
  assert.equal(stale.rr, 0.5);
  const abstain = scoreCase({ id: "z", category: "abstention", query: "q", expect: { empty: true } }, []);
  assert.equal(abstain.pass, true);
  assert.equal(abstain.recall, null);
});
