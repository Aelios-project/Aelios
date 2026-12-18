import { stripCodeContent } from "../gateway/coding";
import type { GlossaryRow } from "../db/v2/glossary";
import { parseStringArray } from "../utils/parse";
import { isDistinctiveToken } from "./queryShape";

export const LEXICAL_ANCHOR_MAX_DOC_FREQ = 3;
export const LEXICAL_ANCHOR_MAX_DOC_RATIO = 0.2;
export const LEXICAL_ANCHOR_MIN_TOTAL_FOR_RATIO = 5;
// D1 allows five compound terms. One is the bounded count of active records.
export const MAX_ANCHOR_PROBES = 4;
const COUNT_CAP = Math.ceil(LEXICAL_ANCHOR_MAX_DOC_FREQ / LEXICAL_ANCHOR_MAX_DOC_RATIO);

export function isRareDocFreq(df: number, total: number): boolean {
  if (df < 1 || df > LEXICAL_ANCHOR_MAX_DOC_FREQ || df > total) return false;
  return total < LEXICAL_ANCHOR_MIN_TOTAL_FOR_RATIO
    ? total === 1 || df < total
    : df / total <= LEXICAL_ANCHOR_MAX_DOC_RATIO;
}

// Match a conversational topic, never a sliding window. Book titles and
// identifiers embedded in unrelated prose are not evidence of a request.
const TOPIC = /(?:想起|想到|聊聊|谈谈|说起|提到|见到|遇见|联系|讨厌|关于|名叫|叫做|看了)(?:了)?\s*/u;
const PARTICLES = /(?:[啊呀呢吗吧嘛哦]|最近怎么样|是谁|怎么样){1,2}$/u;
const HAN_NAME = /^[\p{Script=Han}]{2,8}$/u;
const IDENTIFIER = /^(?:[A-Z][a-z]{2,}|[A-Z]{2,}\d+|[A-Za-z]{2,}[-_]\d+)$/;
const GENERIC = /^(?:[这那一哪几]个|[昨今明每]天|[你我他她]们?|去看|老公|老婆|刚刚|最近|然后|真的|怎么|什么|喜欢|讨厌|晚上|下雨|喝|吃|想要|不想)|[了的很又好去来在要不想]|.{2,}(?:老师|医生|教授|导演)$/u;

export function anchorText(query: string): string {
  // Remove whole URL tokens, including schemeless hosts with paths. Use
  // the gateway's code filter for explicit REST/MCP queries as well.
  return stripCodeContent(query).replaceAll("[code]", " ")
    .replace(/^[ \t]*(?:const|let|var)\s+[\w$]+\s*=[^\r\n]*/gm, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/(?:\b[a-z][a-z0-9+.-]{0,20}:\/\/|\b(?:[a-z0-9-]{1,63}\.)+[a-z]{2,24}\b)[^\s，。！？、]*/gi, " ");
}

export function extractAnchorCandidates(query: string): string[] {
  return topicCandidates(anchorText(query));
}

function topicCandidates(text: string): string[] {
  const found = new Set<string>();
  const clauses = text.split(/[，。！？、,!?；;\n]+/u).map(t => t.trim()).filter(Boolean);
  for (const [i, clause] of clauses.entries()) {
    const parts = clause.split(TOPIC);
    const focused = parts.length > 1;
    // A bare name, an explicit list, or the object of a topic cue.
    // Never strip out a title suffix and guess how far left a name goes.
    if (!focused && clauses.length > 1 && i !== clauses.length - 1) continue;
    const tail = parts[parts.length - 1].replace(PARTICLES, "").trim();
    const list = tail.split(/和|与|\s+/u).filter(Boolean);
    if (list.length > 1 && list.some(t => !HAN_NAME.test(t) && !IDENTIFIER.test(t))) continue;
    for (const raw of list) {
      const term = raw.trim().replace(/^(?:《([^》]+)》|「([^」]+)」|【([^】]+)】)$/u, "$1$2$3");
      if (!isDistinctiveToken(term) || term.length > 24) continue;
      if (HAN_NAME.test(term)) {
        if (GENERIC.test(term) || (!focused && term === raw && term.length > 4)) continue;
      } else if (!IDENTIFIER.test(term) || /^(?:utf|iso|http|error|sha|gb|ascii)[-_]?\d+$/i.test(term)) continue;
      found.add(term);
    }
  }
  return [...found].slice(-MAX_ANCHOR_PROBES);
}

// A short word in the middle of another word isn't a mention. For Han,
// require an explicit break or a recognizable context on both sides.
const LEFT = /(?:[^\p{Script=Han}]|想起|想到|聊聊|谈谈|说起|提到|见到|遇见|联系|讨厌|关于|名叫|叫做|朋友|同事|昵称|别名|叫|和|与|是|的|找|问)$/u;
const RIGHT = /^(?:[^\p{Script=Han}]|最近|今天|昨天|明天|后来|其实|写|住|送|说|去|推荐|参加|喜欢|认识|是|在|的|有|很|会|又|和|与|了|吗|呢|呀|啊|吧)/u;

function mention(text: string, term: string, subject: boolean): boolean {
  if (!term) return false;
  const lower = text.toLowerCase();
  const token = term.toLowerCase();
  for (let i = lower.indexOf(token); i >= 0; i = lower.indexOf(token, i + token.length)) {
    const before = lower.slice(Math.max(0, i - 8), i);
    const after = lower.slice(i + token.length, i + token.length + 24);
    if (/^[a-z0-9_-]/.test(token) && /[a-z0-9_-]$/.test(before)) continue;
    if (/[a-z0-9_-]$/.test(token) && /^[a-z0-9_-]/.test(after)) continue;
    if (/^\p{Script=Han}/u.test(token) && before && !LEFT.test(before)) continue;
    if (/\p{Script=Han}$/u.test(token) && after && !RIGHT.test(after)) continue;
    if (!subject) return true;
    // Independent corroboration in the card: an explicit naming phrase,
    // heading, or the subject of a statement. Mere presence is insufficient.
    if (/(?:名叫|叫做|名字是|昵称是|别名是|朋友|同事|叫)[「【“《]?$/u.test(before)) return true;
    if (before && !/[。！？；\n「【“《]$/u.test(before)) continue;
    // A bare "X is …" also fits food, objects and everyday phrases.
    // Require a heading, an identity statement or an action by the subject.
    const predicate = after.trimStart();
    if (/^[：:」】”》]/u.test(predicate) || /^(?:说|写|住|送|推荐|参加|认识|喜欢|很喜欢)/u.test(predicate)) return true;
    if (/^是[^，。！？；]{0,12}(?:名字|昵称|朋友|同事|同学|老师|作者|博主|网友|一个人|的人|猫|狗|宠物|角色|作品|一本|一部|项目|模型)/u.test(predicate)) return true;
    if (/^(?:is |was )(?:my |her |his |an? )?(?:friend|colleague|teacher|author|cat|dog|project|model)\b/.test(predicate)) return true;
    if (token.length > 2 && /^(?:的(?:资料|个人|记录|卡片)|其实|后来|最近|昨天|今天|明天|又)/u.test(predicate)) return true;
  }
  return false;
}

export function matchAnchorTerm(text: string, terms: string[]): string | undefined {
  return terms.find(term => mention(text, term, false));
}

export function cardAnchor(text: string, terms: string[], glossary?: Set<string>, tags: string[] = []): string | undefined {
  return terms.find(term => mention(text, term, !glossary?.has(term) && !tags.includes(term)));
}

export function glossaryTrigger(query: string, row: GlossaryRow): string | undefined {
  return matchAnchorTerm(query, [row.term, ...parseStringArray(row.aliases)]
    .map(t => t.trim()).filter(t => t.length >= 2).sort((a, b) => b.length - a.length));
}

// Compare raw reranker scores, never the recency penalty from the previous
// request. Resolve ties identically on all surfaces, even for equal terms.
export function compareAnchors(query: string,
  a: { score: number; term: string; id: string }, b: { score: number; term: string; id: string }): number {
  const index = (term: string) => query.toLowerCase().indexOf(term.toLowerCase());
  return b.score - a.score || index(a.term) - index(b.term) || b.term.length - a.term.length ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export interface LexicalAnchors {
  terms: string[];
  glossary: Set<string>;
  ids: string[];
}

export async function findLexicalAnchors(
  db: D1Database,
  input: { namespace: string; cleanQuery: string; glossaryTerms: string[]; now: number }
): Promise<LexicalAnchors> {
  const glossary = new Set(input.glossaryTerms.filter(t => [...t].length >= 3));
  const short = new Set(input.glossaryTerms.filter(t => !glossary.has(t)));
  const inferred = topicCandidates(input.cleanQuery).filter(t => !short.has(t));
  const probes = [...new Set([...glossary, ...inferred])].slice(0, MAX_ANCHOR_PROBES);
  const terms = [...glossary];
  const ids = new Set<string>();
  if (!probes.length) return { terms, glossary, ids: [] };

  // A fourth match disqualifies a rare term. Fetch the matching IDs in the
  // same statement so a low-importance card never needs a second text scan.
  const active = `namespace = ? AND status = 'active'
    AND (version_status IS NULL OR version_status != 'superseded')
    AND NOT EXISTS (SELECT 1 FROM memory_lifecycle WHERE memory_id = memories.id
      AND julianday(valid_until) <= julianday(?))`;
  const scope = [input.namespace, new Date(input.now).toISOString()];
  const parts = probes.map((_, i) => `SELECT ${i} AS probe, id FROM (
    SELECT id FROM memories WHERE ${active} AND instr(lower(content), lower(?)) > 0
    LIMIT ${LEXICAL_ANCHOR_MAX_DOC_FREQ + 1})`);
  const binds = probes.flatMap(term => [...scope, term]);
  if (probes.some(t => !glossary.has(t))) {
    parts.push(`SELECT -1 AS probe, id FROM (SELECT id FROM memories WHERE ${active} LIMIT ${COUNT_CAP})`);
    binds.push(...scope);
  }
  try {
    const { results } = await db.prepare(parts.join(" UNION ALL ")).bind(...binds).all<{ probe: number; id: string }>();
    const total = results.filter(r => r.probe === -1).length;
    probes.forEach((term, i) => {
      const rows = results.filter(r => r.probe === i);
      if (!glossary.has(term)) {
        if (!isRareDocFreq(rows.length, total)) return;
        terms.push(term);
      }
      for (const row of rows) ids.add(row.id);
    });
  } catch (error) {
    console.error("lexical anchor probe failed; using glossary only", { namespace: input.namespace, error });
  }
  return { terms: terms.sort((a, b) => b.length - a.length), glossary, ids: [...ids] };
}
