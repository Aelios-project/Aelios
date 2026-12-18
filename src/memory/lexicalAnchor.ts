import type { GlossaryRow } from "../db/v2/glossary";
import { parseStringArray } from "../utils/parse";
import { isDistinctiveToken } from "./queryShape";

export const LEXICAL_ANCHOR_MAX_DOC_FREQ = 3;
export const LEXICAL_ANCHOR_MAX_DOC_RATIO = 0.2;
export const LEXICAL_ANCHOR_MIN_TOTAL_FOR_RATIO = 5;
export const LEXICAL_ANCHOR_MIN_SCORE = 0.02;
// D1 allows five compound terms. One is the bounded count of active records.
const MAX_PROBES = 4;
const COUNT_CAP = Math.ceil(LEXICAL_ANCHOR_MAX_DOC_FREQ / LEXICAL_ANCHOR_MAX_DOC_RATIO);

export function isRareDocFreq(df: number, total: number): boolean {
  if (df < 1 || df > LEXICAL_ANCHOR_MAX_DOC_FREQ || df > total) return false;
  return total < LEXICAL_ANCHOR_MIN_TOTAL_FOR_RATIO
    ? total === 1 || df < total
    : df / total <= LEXICAL_ANCHOR_MAX_DOC_RATIO;
}

// Only probe explicit names, title-bearing names and structured identifiers.
// Never infer a name from an arbitrary substring, a bare English word or a URL.
function outsideLinks(query: string): string {
  return query.replace(/(?:[a-z]+:\/\/|www\.)[^\s，。！？、]+/gi, " ");
}

export function extractAnchorCandidates(query: string): string[] {
  const text = outsideLinks(query);
  const found: string[] = [];
  // A two-character stem plus a title can occur anywhere in unsegmented
  // Chinese. Neither the stem nor the title qualifies on its own.
  const forms = /《([\p{Script=Han}]{3,12})》|(?<![a-z0-9_-])([a-z][a-z0-9]*(?:[-_][a-z0-9]+)+)(?![a-z0-9_-])|([\p{Script=Han}]{2}(?:大师|老师|博士|教授|先生|女士|小姐|导演|医生))/giu;
  for (const m of text.matchAll(forms)) {
    const term = m[1] || m[2] || m[3];
    if (term.length > 24 || !isDistinctiveToken(term)) continue;
    if (m[2] && !/\d/.test(term)) continue;
    if (m[3] && /[的了是有和在我你他她]/.test(term.slice(0, 2))) continue;
    found.push(term);
  }
  return [...new Set(found.reverse())].slice(0, MAX_PROBES);
}

export function matchAnchorTerm(text: string, terms: string[]): string | undefined {
  const lower = text.toLowerCase();
  for (const term of terms) {
    const token = term.toLowerCase();
    if (!lower.includes(token)) continue;
    // "lmc-5" must not match "lmc-50" or "other-lmc-5".
    if (/^[a-z0-9_-]+$/.test(token) && !new RegExp(`(?<![a-z0-9_-])${token}(?![a-z0-9_-])`).test(lower)) continue;
    return term;
  }
  return undefined;
}

export function glossaryTrigger(query: string, row: GlossaryRow): string | undefined {
  return matchAnchorTerm(outsideLinks(query), [row.term, ...parseStringArray(row.aliases)]
    .map(t => t.trim()).filter(t => t.length >= 2).sort((a, b) => b.length - a.length));
}

export interface LexicalAnchors {
  terms: string[];
  glossary: Set<string>;
  ids: string[];
}

export async function findLexicalAnchors(
  db: D1Database,
  input: { namespace: string; query: string; glossaryTerms: string[]; now: number }
): Promise<LexicalAnchors> {
  const glossary = new Set(input.glossaryTerms);
  const probes = [...new Set([...glossary, ...extractAnchorCandidates(input.query)])].slice(0, MAX_PROBES);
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
