import { stripCodeContent } from "../gateway/coding";
import type { GlossaryRow } from "../db/v2/glossary";
import { parseStringArray } from "../utils/parse";
import { isDistinctiveToken } from "./queryShape";

export const LEXICAL_ANCHOR_MAX_DOC_FREQ = 3;
export const LEXICAL_ANCHOR_MAX_DOC_RATIO = 0.2;
export const LEXICAL_ANCHOR_MIN_TOTAL_FOR_RATIO = 5;
export const LEXICAL_ANCHOR_MIN_SCORE = 0.05;
// D1 allows five compound terms. One is the bounded count of active records.
export const MAX_ANCHOR_PROBES = 4;
const COUNT_CAP = Math.ceil(LEXICAL_ANCHOR_MAX_DOC_FREQ / LEXICAL_ANCHOR_MAX_DOC_RATIO);

export function readLexicalAnchorMinScore(env: { RECALL_LEXICAL_ANCHOR_MIN_SCORE?: string }): number {
  const raw = Number(env.RECALL_LEXICAL_ANCHOR_MIN_SCORE ?? LEXICAL_ANCHOR_MIN_SCORE);
  return Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 1) : LEXICAL_ANCHOR_MIN_SCORE;
}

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
    // A lone bare Han word carries no naming context worth a probe.
    // Bracketed forms still count, as do explicit topics above.
    if (!focused && clauses.length === 1 && list.length === 1 && HAN_NAME.test(list[0]) && [...list[0]].length <= 4
      && !/^[《「【“]/u.test(list[0])) continue;
    for (const raw of list) {
      const term = raw.trim().replace(/^(?:《([^》]+)》|「([^」]+)」|【([^】]+)】)$/u, "$1$2$3");
      if (!isDistinctiveToken(term) || term.length > 24) continue;
      if (HAN_NAME.test(term)) {
        if (GENERIC.test(term) || (!focused && term === raw && term.length > 4)) continue;
      } else if (!IDENTIFIER.test(term) || /^(?:utf|iso|http|error|sha|gb|ascii)[-_]?\d+$/i.test(term)) continue;
      found.add(term);
    }
    // Sentence-initial topic with no cue, for example a name directly
    // followed by a time or state word. The probe still has to find
    // corroborated, rare cards before anything is backed up.
    if (!focused) {
      const head = clause.match(/^([\p{Script=Han}]{2,4}?)(?:今天|昨天|明天|今晚|昨晚|真的|很|来找|来了|去|说|在|是|的|有|会)/u)?.[1];
      if (head && !GENERIC.test(head)) found.add(head);
    }
  }
  return [...found].slice(-MAX_ANCHOR_PROBES);
}

// A short word in the middle of another word isn't a mention. For Han,
// require an explicit break or a recognizable context on both sides.
const LEFT = /(?:[^\p{Script=Han}]|想起|想到|聊聊|谈谈|说起|提到|见到|遇见|联系|讨厌|关于|名叫|叫做|朋友|同事|昵称|别名|叫|和|与|是|的|找|问|群里(?:的|那个)?|那个|这个)$/u;
const RIGHT = /^(?:[^\p{Script=Han}]|最近|今天|昨天|明天|后来|其实|写|住|送|说|去|推荐|参加|喜欢|认识|是|在|的|有|很|会|又|和|与|了|吗|呢|呀|啊|吧)/u;

function mention(text: string, term: string, subject: boolean, strictLeft = false): boolean {
  if (!term) return false;
  const lower = text.toLowerCase();
  const token = term.toLowerCase();
  for (let i = lower.indexOf(token); i >= 0; i = lower.indexOf(token, i + token.length)) {
    const before = lower.slice(Math.max(0, i - 8), i);
    const after = lower.slice(i + token.length, i + token.length + 24);
    if (/^[a-z0-9_-]/.test(token) && /[a-z0-9_-]$/.test(before)) continue;
    if (/[a-z0-9_-]$/.test(token) && /^[a-z0-9_-]/.test(after)) continue;
    if (/^\p{Script=Han}/u.test(token) && before) {
      const leftOk = strictLeft
        ? /(?:[^\p{Script=Han}]|想起|想到|聊聊|谈谈|说起|提到|见到|遇见|联系|讨厌|关于|名叫|叫做|朋友|同事|同学|群友|昵称|别名)$/u.test(before)
        : LEFT.test(before);
      if (!leftOk) continue;
    }
    if (/\p{Script=Han}$/u.test(token) && after && !RIGHT.test(after)) continue;
    if (!subject) return true;
    // Corroboration has to say that this is a name. A subject followed
    // by an ordinary verb does not, since everyday nouns do that too.
    if (/(?:名叫|叫做|名字是|昵称是|网名是|别名是|自称是|叫)[「【“《]?\s*$/u.test(before)) return true;
    if (token.length >= 3
      && /(?:朋友|同事|同学|好友|群友|网友|群里(?:的|那个|的那个)?|我家|我们家)[「【“《]?\s*$/u.test(before)) return true;
    const predicate = after.trimStart();
    if (/^是[^，。！？；]{0,12}(?:名字|昵称|网名|朋友|同事|同学|群友|好友|家人|老师|作者|博主|网友|一个人|的人|猫|狗|宠物|角色|作品|一本|一部|项目|模型|姐姐|哥哥|妹妹|弟弟)/u.test(predicate)) return true;
    if (/^(?:is |was )(?:my |her |his |the |an? )?(?:friend|colleague|classmate|teacher|author|cat|dog|person|project|model)\b/.test(predicate)) return true;
    if (/^的\s*(?:[A-Za-z][A-Za-z0-9_-]*\d|项目|仓库|作品|论文|代码|资料|个人记录|记录|卡片)/u.test(predicate)) return true;
    if (/^[」】”》]\s*(?:[(（](?:女|男|她|他|是|在|住|来自)|[,，]\s*(?:是|一个|一位))/u.test(predicate)) return true;
    const atStart = !before || /[。！？；\n「【“《]$/u.test(before);
    if (atStart && token.length >= 4 && /^(?:说|写|住|送|推荐|参加|认识|很?喜欢|很爱|很讨厌|擅长)/u.test(predicate)) return true;
    if (atStart && token.length >= 4 && /^(?:其实|后来|最近|昨天|今天|明天|今晚|昨晚)(?:又|很|怕|在|去了|去|来|加入|参加|离开|成为|是|讨厌|喜欢)/u.test(predicate)) return true;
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
  const terms = [row.term, ...parseStringArray(row.aliases)]
    .map(t => t.trim()).filter(t => t.length >= 2).sort((a, b) => b.length - a.length);
  return terms.find(term => mention(query, term, false, true));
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
