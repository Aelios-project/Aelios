import { strict as assert } from "node:assert";
import { test } from "node:test";
import { identityNamespace, type Identity } from "../src/gateway/config";
import { canonical, classifyTurn, inputItems } from "../src/gateway/protocol";
import { prepareExchange } from "../src/gateway/record";
import { sha256Hex } from "../src/utils/hash";

// canonical() takes an optional memo, and prepareExchange builds its two fingerprints with a shared one. The
// reference is the previous canonical(), verbatim (its map passed index and array, which it ignored).
function previous(value: any): string {
  if (Array.isArray(value)) return `[${value.map((item) => previous(item)).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${previous(value[k])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

const shared = { role: "user", content: [{ type: "text", text: "共享的消息" }] };
// biome-ignore lint/suspicious/noSparseArray: a hole is one of the shapes compared
const holes = [1, , 3];
const values: unknown[] = [null, undefined, 0, -0, 1.5, "字\n\"q\"", true, [], {}, [shared, shared, { nested: shared }],
  { b: 1, a: [undefined, () => 1, Symbol.for("s")], c: { z: null, y: undefined } }, new Date(0), holes,
  { "": "empty key", "é": 1, "1": "numeric key", toJSON: "plain field" }];

test("canonical with a memo gives the previous text, also for shared, repeated and odd values", () => {
  const map = new WeakMap<object, string>();
  for (const value of values) {
    assert.equal(canonical(value), previous(value));
    assert.equal(canonical(value, { map }), previous(value));
    assert.equal(canonical(value, { map }), previous(value), "again, from the memo");
    for (const depth of [0, 1, 2, 4]) {
      assert.equal(canonical(value, { map, store: false, depth }), previous(value), `read-only, depth ${depth}`);
      assert.equal(canonical(value, { map: new WeakMap(), depth }), previous(value), `fresh map, depth ${depth}`);
    }
  }
  assert.equal(canonical([shared, values], { map }), previous([shared, values]));
  // A read-only pass adds nothing to the map.
  const untouched = { a: [{ b: 1 }] };
  canonical(untouched, { map, store: false });
  assert.equal(map.has(untouched) || map.has(untouched.a), false);
});

test("prepareExchange ids are those of the previous separate fingerprints", async () => {
  const identity = { slug: "partner", keys: ["CHATBOX_API_KEY"], models: ["*"] } as unknown as Identity;
  const messages = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: i % 3 ? `第${i}句` : [{ type: "text", text: `第${i}句` }] }));
  for (const [protocol, body] of [
    ["chat", { model: "partner", stream: true, messages, tools: [{ type: "function", function: { name: "f", parameters: { type: "object" } } }] }],
    ["messages", { model: "partner", system: "系统", messages: messages.slice(1), max_tokens: 10 }],
    ["responses", { model: "partner", instructions: "系统", input: "只有一句字符串输入" }],
    ["responses", { model: "partner", input: messages.map((m) => ({ type: "message", role: m.role, content: typeof m.content === "string"
      ? [{ type: m.role === "user" ? "input_text" : "output_text", text: m.content }] : m.content })),
      tools: [{ type: "function", name: "f", parameters: { type: "object" } }] }]
  ] as const) {
    for (const requestId of ["", "req-1"]) {
      const request = new Request("https://x/v1/chat/completions", { method: "POST", headers: requestId ? { "x-aelios-request-id": requestId } : {} });
      const turn = classifyTurn(body, protocol);
      const got = await prepareExchange(request, body, identity, protocol, turn, "chatbox");
      const scope = previous([identityNamespace(identity), identity.slug, "chatbox", "unscoped"]);
      const prefix = inputItems(body, protocol).slice(0, turn.index + 1);
      assert.equal(got.userId, `gw_user_${await sha256Hex(previous([scope, protocol, prefix]))}`);
      assert.equal(got.id, `gw_req_${await sha256Hex(previous([scope, protocol, turn.kind, body, requestId]))}`);
      assert.equal(got.conversationId, `gw_${await sha256Hex(scope)}`);
    }
  }
});
