import { strict as assert } from "node:assert";
import { test } from "node:test";
import { splitSseEvents } from "../src/utils/sseParser";

// splitSseEvents now keeps each separator's next position instead of searching for both from every event start
// (quadratic on a large input). The reference is the previous version, verbatim; outputs must be identical.
function previous(input: string): { events: string[]; rest: string } {
  const events: string[] = [];
  let start = 0;
  for (;;) {
    const nextLf = input.indexOf("\n\n", start);
    const nextCrLf = input.indexOf("\r\n\r\n", start);
    let next = -1;
    let separatorLength = 0;
    if (nextLf !== -1 && (nextCrLf === -1 || nextLf < nextCrLf)) { next = nextLf; separatorLength = 2; }
    else if (nextCrLf !== -1) { next = nextCrLf; separatorLength = 4; }
    if (next === -1) break;
    events.push(input.slice(start, next));
    start = next + separatorLength;
  }
  return { events, rest: input.slice(start) };
}

let seed = 7;
const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const event = (i: number) => `event: e${i}\ndata: {"t":"第${i}句，\\n不是分隔"}`;
function stream(n: number, sep: (i: number) => string): string {
  let s = "";
  for (let i = 0; i < n; i++) s += event(i) + sep(i);
  return `${s}data: unfinished`;
}

const inputs: Record<string, string> = {
  LF: stream(300, () => "\n\n"),
  CRLF: stream(300, () => "\r\n\r\n").replace(/([^\r])\n(?!\n)/g, "$1\r\n"),
  mixed: stream(300, (i) => ["\n\n", "\r\n\r\n", "\n\r\n\r\n", "\r\n\n", "\n\n\n"][i % 5]),
  random: Array.from({ length: 4000 }, () => ["a", "\n", "\r", "字", ":"][Math.floor(rand() * 5)]).join(""),
  empty: "",
  separatorsOnly: "\n\n\r\n\r\n\n\n\r\n\r\n\n"
};

test("splitSseEvents gives exactly the previous events and rest, whole input", () => {
  for (const [name, input] of Object.entries(inputs)) assert.deepEqual(splitSseEvents(input), previous(input), name);
});

test("splitSseEvents fed in pieces (as a stream reader does, carrying the rest) matches, with cuts inside separators", () => {
  for (const [name, input] of Object.entries(inputs)) {
    for (const size of [1, 2, 3, 5, 7, 64, 1000]) {
      let restNew = ""; let restOld = "";
      const eventsNew: string[] = []; const eventsOld: string[] = [];
      for (let i = 0; i < input.length; i += size) {
        const a = splitSseEvents(restNew + input.slice(i, i + size));
        const b = previous(restOld + input.slice(i, i + size));
        eventsNew.push(...a.events); restNew = a.rest;
        eventsOld.push(...b.events); restOld = b.rest;
      }
      assert.deepEqual({ eventsNew, restNew }, { eventsNew: eventsOld, restNew: restOld }, `${name}, ${size}-character pieces`);
    }
  }
});

test("splitSseEvents is linear in its input: a 64 KiB block without CRLF is not rescanned per event", () => {
  const block = stream(2000, () => "\n\n");
  const crlf = stream(2000, () => "\r\n\r\n");
  for (const input of [block, crlf]) {
    assert.equal(splitSseEvents(input).events.length, 2000);
    // Work, not time: count how much of the input indexOf may scan, through a String wrapper.
    let scanned = 0;
    const original = String.prototype.indexOf;
    String.prototype.indexOf = function (this: string, search: string, from?: number) {
      const found = original.call(this, search, from);
      scanned += (found === -1 ? this.length : found + search.length) - (from ?? 0);
      return found;
    };
    try { splitSseEvents(input); } finally { String.prototype.indexOf = original; }
    assert.ok(scanned < 3 * input.length, `scanned ${scanned} characters of ${input.length}`);
  }
});
