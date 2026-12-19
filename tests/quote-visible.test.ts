import { strict as assert } from "node:assert";
import { test } from "node:test";
import { quoteVisibleIn, type QuoteHit } from "../src/memory/quotes";
import { cleanMessageText } from "../src/utils/sanitize";

// searchQuotes now cleans the request's visible history once per search instead of once per quote candidate
// (quoteVisibleIn did both on every call). The reference is the previous quoteVisibleIn, verbatim.
function previous(hit: Pick<QuoteHit, "content" | "excerpt">, contextText: string): boolean {
  const ctx = cleanMessageText(contextText).replace(/\s+/g, " ");
  if (!ctx.trim()) return false;
  let core = cleanMessageText(hit.excerpt || hit.content).replace(/\s+/g, " ").replace(/^[…\s]+|[…\s]+$/g, "");
  if (core.length > 200) core = core.slice(Math.floor((core.length - 200) / 2), Math.floor((core.length - 200) / 2) + 200);
  if (core.length < 8) core = cleanMessageText(hit.content).replace(/\s+/g, " ").trim().slice(0, 160);
  return core.length >= 8 && ctx.includes(core);
}

test("quoteVisibleIn decides as before for quotes inside, outside and partly inside the visible history", () => {
  const said = "我明天要去医院复查，记得提醒我带上病历本和医保卡。";
  const long = "从前有座山，山里有座庙。".repeat(30);
  const contexts = ["", "   ", `用户：${said}\n助手：好的`, `<system-reminder>${said}</system-reminder>\n别的话`, `前文 ${long} 后文`,
    `[12-19 周六 10:00] ${said.replace("，", "，\n  ")}`, "完全无关的一段对话"];
  const hits: Pick<QuoteHit, "content" | "excerpt">[] = [{ content: said, excerpt: "" }, { content: said, excerpt: "…记得提醒我带上病历本…" }, { content: long, excerpt: "" }, { content: "短句", excerpt: "" },
    { content: "短句子但内容不在里面也不够长", excerpt: "…短…" }, { content: `带空白 ${said}\n\n`, excerpt: "" }];
  for (const ctx of contexts) for (const hit of hits) assert.equal(quoteVisibleIn(hit, ctx), previous(hit, ctx), `${JSON.stringify(hit).slice(0, 40)} in ${JSON.stringify(ctx).slice(0, 40)}`);
});
