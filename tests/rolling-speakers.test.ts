import assert from "node:assert/strict";
import test from "node:test";
import { dreamWindowExtractor } from "../src/memory/rolling/extract";
import type { RollingPacket } from "../src/memory/rolling/payload";
import { sqliteFixture } from "./support/sqlite";

const packet = (): RollingPacket => ({
  window: { key: "w1", from_seq: 1, to_seq: 2 },
  rolling_state: { episodes: [], open: [] } as unknown as RollingPacket["rolling_state"],
  messages: [{ id: "m1", seq: 1, role: "user", content: "我决定十二月起不续 Grok 了。", created_at: "2026-11-30T10:00:00.000Z" }] as unknown as RollingPacket["messages"],
  recall_hits: [],
  explicit_writes: []
});

async function promptFor(env: any): Promise<string> {
  let prompt = "";
  env.AI = { async run(_model: string, input: any) {
    prompt = input.messages.map((message: any) => message.content).join("\n");
    return { response: JSON.stringify({ events: [], state_delta: {} }) };
  } };
  await dreamWindowExtractor(env, "default", "workers-ai/@cf/openai/gpt-oss-120b").extract(packet());
  return prompt;
}

test("daytime candidates name both people instead of 用户/助手", async (t) => {
  // 2026-11-30: the nightly extraction named them, but daytime candidates read "用户决定……".
  const { db } = sqliteFixture(t);
  const identity = { slug: "danjiu", namespace: "default", userName: "咲咲", assistantName: "旦九", keys: ["CHATBOX_API_KEY"], models: ["*"] };
  const prompt = await promptFor({ DB: db, GATEWAY_CONFIG: JSON.stringify({ version: 3, identities: [identity], settings: {} }) });
  assert.match(prompt, /role "user" is 咲咲 and role "assistant" is 旦九/);
  assert.match(prompt, /Never use generic labels like user\/assistant or 用户\/助手/);
});

test("without names set, the daytime prompt adds no speaker rule", async (t) => {
  const { db } = sqliteFixture(t);
  const prompt = await promptFor({ DB: db });
  assert.doesNotMatch(prompt, /Speakers:/);
});
