import type { GlossaryRow } from "../db/v2/glossary";
import { parseStringArray } from "../utils/parse";
import type { MemoryRecord } from "../types";
import { extractAnchorCandidates, isAnchorCandidateToken } from "./queryShape";

/** Maximum active memories a non-glossary term may appear in to still count as rare. */
export const LEXICAL_ANCHOR_MAX_DOC_FREQ = 3;
/** Maximum fraction of active memories a term may appear in once a space reaches the minimum size. */
export const LEXICAL_ANCHOR_MAX_DOC_RATIO = 0.2;
/** Minimum active memory count before the ratio cap applies (so a 1-memory space can match 1/1). */
export const LEXICAL_ANCHOR_MIN_TOTAL_FOR_RATIO = 5;
/** Maximum non-glossary candidate terms checked in one aggregate D1 query. */
export const MAX_ANCHOR_PROBE_TERMS = 32;

export function isStrongAnchorSurface(term: string): boolean {
  const t = term.trim();
  return t.length >= 4 || (t.length >= 3 && /^[a-z0-9]+$/i.test(t));
}

export function isRareDocFreq(df: number, total: number, term?: string): boolean {
  if (df < 1 || total < 1) return false;
  if (df > LEXICAL_ANCHOR_MAX_DOC_FREQ) return false;
  if (total < LEXICAL_ANCHOR_MIN_TOTAL_FOR_RATIO) {
    // In tiny spaces (< 5 memories), require a longer/stronger surface form so
    // a 2-char common word like "下雨" cannot turn 1/1 into a rare proper noun.
    if (term !== undefined && !isStrongAnchorSurface(term)) return false;
    return total === 1 ? df === 1 : df < total;
  }
  return df / total <= LEXICAL_ANCHOR_MAX_DOC_RATIO;
}

/** Matched glossary surface forms verbatim from the query (term and/or aliases). */
export function matchedGlossaryTerms(query: string, rows: GlossaryRow[]): string[] {
  const lower = query.toLowerCase();
  if (!lower || !rows.length) return [];
  const terms = new Set<string>();
  for (const row of rows) {
    const term = row.term.trim();
    if (term.length >= 2 && lower.includes(term.toLowerCase())) terms.add(term);
    for (const alias of parseStringArray(row.aliases)) {
      const cleaned = alias.trim();
      if (cleaned.length >= 2 && lower.includes(cleaned.toLowerCase())) terms.add(cleaned);
    }
  }
  return [...terms].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

/** Drop shorter non-glossary rare terms that are substrings of a longer kept rare term. */
export function pruneSubsumedTerms(rareTerms: string[], glossaryTerms: string[]): string[] {
  const glossarySet = new Set(glossaryTerms.map((t) => t.toLowerCase()));
  const ordered = [...new Set(rareTerms.map((t) => t.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length || a.localeCompare(b));
  const kept: string[] = [];
  for (const term of ordered) {
    const lower = term.toLowerCase();
    if (!glossarySet.has(lower) && kept.some((longer) => longer.toLowerCase().includes(lower))) {
      continue;
    }
    kept.push(term);
  }
  return kept;
}

/** Return the best matching anchor term contained verbatim in text (case-insensitive). */
export function matchAnchorTerm(text: string, anchorTerms: string[] | undefined): string | undefined {
  if (!anchorTerms?.length || !text) return undefined;
  const lower = text.toLowerCase();
  let best: string | undefined;
  for (const raw of anchorTerms) {
    const term = raw.trim();
    if (!term) continue;
    if (lower.includes(term.toLowerCase())) {
      if (!best || term.length > best.length) best = term;
    }
  }
  return best;
}

/**
 * Find conservative rare proper-noun anchor terms in a query for one namespace:
 * - Glossary terms/aliases matched in the query qualify immediately.
 * - Other candidates must pass isAnchorCandidateToken (which enforces isDistinctiveToken)
 *   and occur rarely among active, non-superseded memories in this namespace.
 */
export async function findLexicalAnchorTerms(
  db: D1Database,
  input: { namespace: string; query: string; glossaryRows: GlossaryRow[] }
): Promise<string[]> {
  const glossaryTerms = matchedGlossaryTerms(input.query, input.glossaryRows);
  const glossaryLower = new Set(glossaryTerms.map((t) => t.toLowerCase()));
  const probeTerms = extractAnchorCandidates(input.query, MAX_ANCHOR_PROBE_TERMS)
    .filter((term) => isAnchorCandidateToken(term) && !glossaryLower.has(term.toLowerCase()));
  if (!probeTerms.length) return glossaryTerms;

  try {
    const sumCols = probeTerms.map((_, i) => `SUM(CASE WHEN instr(lower(content), lower(?)) > 0 THEN 1 ELSE 0 END) AS df_${i}`);
    const sql = `SELECT COUNT(*) AS total, ${sumCols.join(", ")}
      FROM memories
      WHERE namespace = ? AND status = 'active'
        AND (version_status IS NULL OR version_status != 'superseded')`;
    const row = await db.prepare(sql).bind(...probeTerms, input.namespace).first<Record<string, unknown>>();
    const total = Number(row?.total ?? 0);
    const rare: string[] = [];
    for (let i = 0; i < probeTerms.length; i++) {
      const df = Number(row?.[`df_${i}`] ?? 0);
      if (isRareDocFreq(df, total, probeTerms[i])) rare.push(probeTerms[i]);
    }
    return pruneSubsumedTerms([...glossaryTerms, ...rare], glossaryTerms);
  } catch (error) {
    console.error("lexical anchor df probe failed; using glossary terms only", { namespace: input.namespace, error });
    return glossaryTerms;
  }
}

/**
 * If hybrid topK crowded out an active memory containing a verified rare anchor term,
 * fetch those few rows directly (bounded by LEXICAL_ANCHOR_MAX_DOC_FREQ per term).
 */
export async function fetchMissingAnchorMemories(
  db: D1Database,
  input: { namespace: string; anchorTerms: string[]; existingContents: string[]; existingIds: Set<string>; now?: number }
): Promise<MemoryRecord[]> {
  const uncovered = input.anchorTerms.filter(
    (term) => !input.existingContents.some((content) => content.toLowerCase().includes(term.toLowerCase()))
  );
  if (!uncovered.length) return [];
  const terms = uncovered.slice(0, 8);
  const clauses = terms.map(() => "instr(lower(content), lower(?)) > 0");
  const nowIso = new Date(input.now ?? Date.now()).toISOString();
  try {
    const result = await db
      .prepare(
        `SELECT * FROM memories
         WHERE namespace = ? AND status = 'active'
           AND (version_status IS NULL OR version_status != 'superseded')
           AND NOT EXISTS (SELECT 1 FROM memory_lifecycle WHERE memory_id = memories.id AND julianday(valid_until) <= julianday(?))
           AND (${clauses.join(" OR ")})
         ORDER BY pinned DESC, importance DESC, updated_at DESC
         LIMIT ?`
      )
      .bind(input.namespace, nowIso, ...terms, Math.min(terms.length * LEXICAL_ANCHOR_MAX_DOC_FREQ, 16))
      .all<MemoryRecord>();
    return (result.results ?? []).filter((row) => !input.existingIds.has(row.id));
  } catch (error) {
    console.error("lexical anchor fetch failed", { namespace: input.namespace, error });
    return [];
  }
}
