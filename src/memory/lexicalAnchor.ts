import { stripCodeContent } from "../gateway/coding";
import type { GlossaryRow } from "../db/v2/glossary";
import { parseStringArray, parseUnitScore } from "../utils/parse";
import { isDistinctiveToken } from "./queryShape";

export const LEXICAL_ANCHOR_MAX_DOC_FREQ = 3;
export const LEXICAL_ANCHOR_MAX_DOC_RATIO = 0.2;
export const LEXICAL_ANCHOR_MIN_TOTAL_FOR_RATIO = 5;
export const LEXICAL_ANCHOR_MIN_SCORE = 0.05;
// D1 allows five compound terms. One is the bounded count of active records.
export const MAX_ANCHOR_PROBES = 4;
const COUNT_CAP = Math.ceil(LEXICAL_ANCHOR_MAX_DOC_FREQ / LEXICAL_ANCHOR_MAX_DOC_RATIO);

export function readLexicalAnchorMinScore(env: { RECALL_LEXICAL_ANCHOR_MIN_SCORE?: string }): number {
  return parseUnitScore(env.RECALL_LEXICAL_ANCHOR_MIN_SCORE) ?? LEXICAL_ANCHOR_MIN_SCORE;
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

const ADDRESS = /^(?:爸爸|妈妈|爸妈|哥哥|姐姐|弟弟|妹妹|家人|爷爷|奶奶|宝宝|宝贝|亲爱的|[男女]?朋友|同学|同事|老板|领导|老师|医生|师傅|客服|房东|群友|网友|好友)$/u;

function plausibleHan(term: string): boolean {
  return HAN_NAME.test(term) && isDistinctiveToken(term) && !GENERIC.test(term) && !ADDRESS.test(term);
}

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
    const topic = parts[parts.length - 1];
    const tail = topic.replace(PARTICLES, "").trim();
    const question = /(?:最近怎么样|是谁|怎么样|呢)[啊呀吗吧嘛哦]?$/u.test(topic);
    const list = tail.split(/和|与|\s+/u).filter(Boolean);
    if (!focused) {
      // Time + personal action is stronger evidence for a two-character
      // subject than a bare verb, e.g. 张伟今天来找我 vs. 火锅很好吃.
      const head = clause.match(/^(\p{Script=Han}{2,4}?)(?:今天|昨天|明天|今晚|昨晚|真的)(.+)$/u);
      if (head && plausibleHan(head[1]) &&
        (head[1].length >= 3 || /^(?:又|刚)?(?:来找|联系|约|发消息|打电话)/u.test(head[2]))) found.add(head[1]);
      const speaker = clause.match(/^([A-Z][a-z]{2,23})\s+(?:said|asked|told|called|wrote)\b/u);
      if (speaker && isDistinctiveToken(speaker[1])) found.add(speaker[1]);
    }
    if (list.length > 1 && list.some(t => !HAN_NAME.test(t) && !IDENTIFIER.test(t))) continue;
    for (const raw of list) {
      const term = raw.trim().replace(/^(?:《([^》]+)》|「([^」]+)」|【([^】]+)】|“([^”]+)”)$/u, "$1$2$3$4");
      if (!isDistinctiveToken(term) || term.length > 24) continue;
      if (HAN_NAME.test(term)) {
        if (!plausibleHan(term)) continue;
        if (!focused && term === raw && !question &&
          ((clauses.length === 1 && list.length === 1) || term.length > 4)) continue;
      } else if (!IDENTIFIER.test(term) || /^(?:utf|iso|http|error|sha|gb|ascii)[-_]?\d+$/i.test(term)) continue;
      found.add(term);
    }
  }
  return [...found].slice(-MAX_ANCHOR_PROBES);
}

// A short word in the middle of another word isn't a mention. For Han,
// require an explicit break or a recognizable context on both sides.
const TOPIC_LEFT = /(?:[^\p{Script=Han}]|想起|想到|聊聊|谈谈|说起|提到|见到|遇见|联系|讨厌|关于|名叫|叫做|朋友|同事|同学|群友|好友|网友|昵称|别名)$/u;
const CONTEXT_LEFT = /(?:叫|和|与|是|的|找|问|说|群里(?:的|那个|的那个)?|那个|这个|我家|我们家)$/u;
const GLOSSARY_LEFT = /(?:和|与|找|问|带|[我你他她]的|[我你他她]家|今天|昨天|明天)$/u;
const RIGHT = /^(?:[^\p{Script=Han}]|最近|今天|昨天|明天|去年|后来|其实|特别|写|住|送|说|去|推荐|参加|喜欢|认识|是|在|的|有|很|会|又|和|与|了|吗|呢|呀|啊|吧|结婚|搬家|来找|发消息|打电话|\p{Script=Han}了)/u;
const ROLE = /(?:朋友|同事|同学|好友|群友|网友|群里(?:的|那个|的那个)?|我家|我们家)$/u;
const INTRODUCTION = /^是(?:[她我他你](?:的|群里的|很喜欢的)|一位|一只)(?:朋友|同事|同学|群友|好友|老师|作者|博主|网友|猫|狗|宠物|角色|姐姐|哥哥|妹妹|弟弟)(?:$|[\s，。！？；、,.!?（(])/u;

function corroborated(token: string, before: string, after: string): boolean {
  const predicate = after.trimStart();
  const atStart = !before.trim() || /[。！？；\n]$/u.test(before.trimEnd());
  if (/(?:名叫|叫做|名字是|昵称是|网名是|别名是|自称是|叫)[「【“《]?\s*$/u.test(before)) return true;
  if (atStart && /^是[我她他你](?:经常提到的|的)(?:名字|昵称|网名)(?:$|[\s，。！？；])/u.test(predicate)) return true;
  if (atStart && token.length >= 3 && INTRODUCTION.test(predicate)) return true;
  if (atStart && /^[a-z]/.test(token) &&
    /^(?:is|was) (?:my |her |his |the |an? )?(?:friend|colleague|classmate|teacher|author|cat|dog|person|project|model)\b/.test(predicate)) return true;
  if (atStart && /^[a-z][a-z0-9_-]*\d$/.test(token) && /^[:：]/u.test(predicate)) return true;
  if (/^的\s*[a-z][a-z0-9_-]*\d(?![a-z0-9_-])/u.test(predicate)) return true;

  // A role alone can introduce an event or object. Require quotation,
  // a personal annotation or an action that identifies the referent.
  const quoted = /[「【“《]$/u.test(before) && /^[」】”》]/u.test(predicate);
  const role = ROLE.test(quoted ? before.slice(0, -1) : before);
  if (quoted && (role || /^[」】”》]\s*(?:[(（](?:女|男|她|他|是|在|住|来自)|[,，]\s*(?:是|一位))/u.test(predicate))) return true;
  if (role && /^[(（](?:女|男)(?:[，,）)\s]|$)/u.test(predicate)) return true;
  if (role && /^(?:去年|最近|今天|昨天)?(?:结婚|搬家|来找|发消息|打电话)/u.test(predicate)) return true;
  if (/[我她他你]家的$/u.test(before) && /^(?:特别|很)(?:黏人|粘人|亲人)/u.test(predicate)) return true;
  if (token.length < 4) return false;
  if ((role || /说$/u.test(before)) && /^(?:今天|昨天|最近)?又?在(?:群里|群聊里|发言|聊天|说话|开玩笑|装懂|抱怨|道歉)/u.test(predicate)) return true;
  // A generic time marker or transitive verb is weak evidence even for
  // longer phrases (毕业论文写了三个月, 周末加班今天又开始了).
  return atStart && /^(?:其实|后来|最近|昨天|今天|明天|今晚|昨晚)?(?:说自己|写过|写了[一两]封|住在|送过|推荐过|参加了|认识|很?喜欢|很爱|很讨厌|擅长|怕|去了|加入了)/u.test(predicate);
}

function mention(text: string, term: string, subject: boolean, glossaryQuery = false): boolean {
  if (!term) return false;
  const lower = text.toLowerCase();
  const token = term.toLowerCase();
  for (let i = lower.indexOf(token); i >= 0; i = lower.indexOf(token, i + token.length)) {
    const before = lower.slice(Math.max(0, i - 12), i);
    const after = lower.slice(i + token.length, i + token.length + 32);
    if (/^[a-z0-9_-]/.test(token) && /[a-z0-9_-]$/.test(before)) continue;
    if (/[a-z0-9_-]$/.test(token) && /^[a-z0-9_-]/.test(after)) continue;
    if (/^\p{Script=Han}/u.test(token) && before && !TOPIC_LEFT.test(before)
      && !(glossaryQuery ? GLOSSARY_LEFT : CONTEXT_LEFT).test(before)) continue;
    if (/\p{Script=Han}$/u.test(token) && after && !RIGHT.test(after)) continue;
    if (!subject || corroborated(token, before, after)) return true;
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
  const parts = probes.map((term, i) => `SELECT ${i} AS probe, id, ${glossary.has(term) ? "NULL AS content, NULL AS tags" : "content, tags"} FROM (
    SELECT id, content, tags FROM memories WHERE ${active} AND instr(lower(content), lower(?)) > 0
    LIMIT ${LEXICAL_ANCHOR_MAX_DOC_FREQ + 1})`);
  const binds = probes.flatMap(term => [...scope, term]);
  if (probes.some(t => !glossary.has(t))) {
    parts.push(`SELECT -1 AS probe, id, NULL AS content, NULL AS tags FROM (SELECT id FROM memories WHERE ${active} LIMIT ${COUNT_CAP})`);
    binds.push(...scope);
  }
  try {
    const { results } = await db.prepare(parts.join(" UNION ALL ")).bind(...binds).all<{ probe: number; id: string; content: string | null; tags: string | null }>();
    const total = results.filter(r => r.probe === -1).length;
    probes.forEach((term, i) => {
      const rows = results.filter(r => r.probe === i);
      if (!glossary.has(term)) {
        if (!isRareDocFreq(rows.length, total)) return;
        // A rare substring alone must not reorder the ordinary query or
        // put unrelated cards into the gateway's lexical fallback.
        if (!rows.some(row => row.content && cardAnchor(row.content, [term], glossary, parseStringArray(row.tags)))) return;
        terms.push(term);
      }
      for (const row of rows) ids.add(row.id);
    });
  } catch (error) {
    console.error("lexical anchor probe failed; using glossary only", { namespace: input.namespace, error });
  }
  return { terms: terms.sort((a, b) => b.length - a.length), glossary, ids: [...ids] };
}
