import { strict as assert } from "node:assert";
import { test } from "node:test";
import { withoutSpaceOrPunctuation } from "../src/memory/recallSelector";

// The recall selector's canonical text used s.toLowerCase().replace(/[\s\p{P}]/gu, ""); the replace is now a table-
// driven scan. The reference is that regex, applied to the same inputs.
const reference = (s: string) => s.replace(/[\s\p{P}]/gu, "");

test("every BMP code unit alone, and next to letters, is kept or dropped as the regex does", () => {
  for (let code = 0; code < 0x10000; code++) {
    const c = String.fromCharCode(code);
    assert.equal(withoutSpaceOrPunctuation(c), reference(c), `U+${code.toString(16)}`);
    const framed = `a${c}字`;
    assert.equal(withoutSpaceOrPunctuation(framed), reference(framed), `U+${code.toString(16)} framed`);
  }
});

test("every astral code point is kept or dropped as the regex does, first seen and from the cache", () => {
  for (const round of [0, 1]) {
    for (let cp = 0x10000; cp <= 0x10ffff; cp++) {
      const c = String.fromCodePoint(cp);
      if (withoutSpaceOrPunctuation(c) !== reference(c)) assert.fail(`U+${cp.toString(16)}, round ${round}`);
    }
  }
  // Punctuation and non-punctuation astral code points repeated (cache hits), with the cache refilled in between.
  const astral = "\u{10100}\u{1F600}\u{12470}\u{20000}\u{1D49C}\u{16E97}\u{1F44D}";
  const text = `${astral}字，${astral}`.repeat(500);
  assert.equal(withoutSpaceOrPunctuation(text), reference(text));
});

test("mixed text, lone and reversed surrogates, runs and edges match the regex", () => {
  let seed = 11;
  const rand = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const pool = ["字", "a", "Z", " ", "\n", "\t", "\u00a0", "\u3000", "\u2028", "\ufeff", "，", "。", "！", "……", "「", "」", "-", "_", "~", "$",
    "\ud83d\ude00", "\ud800\udd01", "\ud800", "\udc00", "\udc00\ud800", "İ", "e\u0301", "\u180e", "\u200b"];
  const cases = ["", " ", "，。", "字", "\ud800", "\udc00", "\ud83d", "a\ud83d", "\ud83d\ude00\ud83d", "  前后  "];
  for (let n = 0; n < 3000; n++) cases.push(Array.from({ length: rand(40) }, () => pool[rand(pool.length)]).join(""));
  for (const s of cases) {
    assert.equal(withoutSpaceOrPunctuation(s), reference(s), JSON.stringify(s));
    assert.equal(withoutSpaceOrPunctuation(s.toLowerCase()), reference(s.toLowerCase()), JSON.stringify(s));
  }
});
