// 事实的有效时间 (event-validity time)。
//
// memory_lifecycle.valid_as_of 是事实开始成立的时间，valid_until 是它不再成立的时间 (不含)。
// 两个都空时什么都不变：召回只在知道窗口的记忆上动排序。
//
// 召回里做三件事：
//   1. 没问时间时，偏向现在成立的：已经结束的降权，还没开始的稍降。
//   2. 问题里带了时间 ("2025年底"、"去年10月"、"下个月")，偏向那时成立的。
//   3. 被替换掉的旧版本平时搜不到 (supersede 会下架它的向量和全文行)，
//      问历史、问某个时间点、或者新版本还没生效时，顺着替换链把旧版本带回来。

import { fetchMemoriesWithLifecycleByIds } from "../db/memories";
import type { Env, MemoryApiRecord } from "../types";

const DAY_MS = 86_400_000;

export type ValidityStatus = "current" | "ended" | "upcoming";

export interface HitValidity {
  valid_from: string | null;
  valid_until: string | null;
  status: ValidityStatus;
}

export interface AsOfRange {
  lo: number;
  hi: number;
}

export function isRecallValidityEnabled(env: Env): boolean {
  const raw = (env.RECALL_VALIDITY ?? "on").trim().toLowerCase();
  return !(raw === "off" || raw === "false" || raw === "0");
}

/**
 * 把写进来的日期规整成能比较的字符串：YYYY、YYYY-MM、YYYY-MM-DD 或带时间的 ISO。
 * 认不出来就返回 null (不写，不报错：有效时间是锦上添花，不该挡住一次写入)。
 */
export function normalizeValidityDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  const ymd = /^(\d{4})(?:-(\d{1,2})(?:-(\d{1,2}))?)?$/.exec(text);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2] ?? 1);
    const day = Number(ymd[3] ?? 1);
    const at = Date.UTC(year, month - 1, day);
    const back = new Date(at);
    if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) return null;
    return back.toISOString().slice(0, 10);
  }
  if (!/^\d{4}-\d{2}-\d{2}T/.test(text)) return null;
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

function toMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : at;
}

/**
 * 有效期的两个时间比先后。"2026-06-01" 和 "2026-06-01T00:00:00Z" 是同一时刻，不能按字符串比。
 * 返回 a 减 b 的毫秒差；有一边读不出来就退回字符串比较的符号。
 */
export function compareValidityTimes(a: string, b: string): number {
  const left = toMs(a);
  const right = toMs(b);
  if (left !== null && right !== null) return left - right;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 两个有效期时间是否同一时刻 (都空也算相同)。 */
export function sameValidityTime(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return compareValidityTimes(a, b) === 0;
}

function utc(year: number, monthIndex: number, day = 1): number {
  return Date.UTC(year, monthIndex, day);
}

function monthRange(year: number, monthIndex: number): AsOfRange {
  return { lo: utc(year, monthIndex), hi: utc(year, monthIndex + 1) };
}

function yearPartRange(year: number, part: string | undefined): AsOfRange {
  switch (part) {
    case "底":
    case "末":
    case "年底":
    case "年末":
      return { lo: utc(year, 10), hi: utc(year + 1, 0) };
    case "初":
    case "年初":
      return { lo: utc(year, 0), hi: utc(year, 2) };
    case "年中":
      return { lo: utc(year, 4), hi: utc(year, 8) };
    case "上半年":
      return { lo: utc(year, 0), hi: utc(year, 6) };
    case "下半年":
      return { lo: utc(year, 6), hi: utc(year + 1, 0) };
    default:
      return { lo: utc(year, 0), hi: utc(year + 1, 0) };
  }
}

const RELATIVE_YEAR: Record<string, number> = { 前年: -2, 去年: -1, 今年: 0, 明年: 1 };
const YEAR_PART = "(年底|年末|年初|年中|上半年|下半年|底|末|初)?";

/**
 * 问题问的是哪段时间。只认写明了的日期和几个常见说法，认不出就是 null，召回照旧。
 * "今天"、"最近"这类不算：它们问的就是现在。
 */
export function parseAsOfRange(query: string, now: number): AsOfRange | null {
  const today = new Date(now);
  const thisYear = today.getUTCFullYear();

  let m = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(query);
  if (m) {
    const lo = utc(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return { lo, hi: lo + DAY_MS };
  }
  m = /(\d{4})年(\d{1,2})月(?:(\d{1,2})[日号])?/.exec(query);
  if (m) {
    if (!m[3]) return monthRange(Number(m[1]), Number(m[2]) - 1);
    const lo = utc(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return { lo, hi: lo + DAY_MS };
  }
  m = new RegExp(`(\\d{4})年${YEAR_PART}`).exec(query);
  if (m) return yearPartRange(Number(m[1]), m[2]);

  m = new RegExp(`(前年|去年|今年|明年)(?:(\\d{1,2})月|${YEAR_PART})`).exec(query);
  if (m) {
    const year = thisYear + RELATIVE_YEAR[m[1]];
    if (m[2]) return monthRange(year, Number(m[2]) - 1);
    return yearPartRange(year, m[3]);
  }
  if (/上个月|上月/.test(query)) return monthRange(thisYear, today.getUTCMonth() - 1);
  if (/下个月|下月/.test(query)) return monthRange(thisYear, today.getUTCMonth() + 1);

  // 没写年份的月日：取不晚于今天的最近一次。
  m = /(\d{1,2})月(\d{1,2})[日号]/.exec(query);
  if (m) {
    let lo = utc(thisYear, Number(m[1]) - 1, Number(m[2]));
    if (lo > now) lo = utc(thisYear - 1, Number(m[1]) - 1, Number(m[2]));
    return { lo, hi: lo + DAY_MS };
  }
  m = /(\d{1,2})月份/.exec(query);
  if (m) {
    const range = monthRange(thisYear, Number(m[1]) - 1);
    return range.lo > now ? monthRange(thisYear - 1, Number(m[1]) - 1) : range;
  }
  return null;
}

interface Window {
  from: number | null;
  until: number | null;
  fromText: string | null;
  untilText: string | null;
  /** 有没有可判断的窗口：写了结束时间，或在替换链上 (前后版本彼此划定了边界)。 */
  known: boolean;
}

function windowOf(record: Pick<MemoryApiRecord, "valid_as_of" | "valid_until" | "created_at" | "supersedes_id">, impliedUntil?: string | null): Window {
  const inChain = Boolean(record.supersedes_id) || impliedUntil !== undefined;
  // 链上的新版本没写开始时间，就当它从写入那天起成立；独立记忆不推断。
  const fromText = record.valid_as_of ?? (record.supersedes_id ? record.created_at : null);
  const untilText = record.valid_until ?? impliedUntil ?? null;
  return {
    from: toMs(fromText),
    until: toMs(untilText),
    fromText,
    untilText,
    known: untilText !== null || inChain
  };
}

function statusOf(window: Window, now: number): ValidityStatus {
  if (window.from !== null && window.from > now) return "upcoming";
  if (window.until !== null && window.until <= now) return "ended";
  return "current";
}

// 问的是过去 ("以前"、"当时")：已经结束的事实就是答案，不降权。
// 不用 recallIntent 的 asksPastOrView：它把"周二"也算进去，"每周二干什么"问的是现在。
const PAST_CUE = /以前|之前|过去|当时|那时|那会|曾经|原来|\b(?:used to|back then|previously|formerly)\b/i;

export function asksAboutPast(query: string): boolean {
  return PAST_CUE.test(query);
}

const ENDED_FACTOR = 0.5;
const UPCOMING_FACTOR = 0.8;
const OUTSIDE_AS_OF_FACTOR = 0.6;
const INSIDE_AS_OF_FACTOR = 1.25;

function factorFor(window: Window, status: ValidityStatus, asOf: AsOfRange | null, pastIntent: boolean): number {
  if (asOf) {
    if (!window.known) return 1;
    const overlaps = (window.from === null || window.from < asOf.hi) && (window.until === null || window.until > asOf.lo);
    if (!overlaps) return OUTSIDE_AS_OF_FACTOR;
    return window.until !== null ? INSIDE_AS_OF_FACTOR : 1;
  }
  if (status === "ended") return pastIntent ? 1 : ENDED_FACTOR;
  if (status === "upcoming") return UPCOMING_FACTOR;
  return 1;
}

interface ValidityHit {
  id: string;
  content: string;
  type: string;
  score: number;
  raw_score?: number;
  version_status?: string | null;
  validity?: HitValidity;
}

type LifecycleRow = Awaited<ReturnType<typeof fetchMemoriesWithLifecycleByIds>>[number];

/** 带侧车的一行 → 有效期计算要用的记录形状。 */
export function validityRecordOf(row: LifecycleRow): MemoryApiRecord {
  const lc = row.lifecycle;
  return {
    ...(row.record as unknown as MemoryApiRecord),
    tags: [],
    pinned: Boolean(row.record.pinned),
    source_message_ids: parseIds(row.record.source_message_ids),
    supersedes_id: lc?.supersedes_id ?? null,
    valid_as_of: lc?.valid_as_of ?? null,
    valid_until: lc?.valid_until ?? null
  };
}

export interface ValidityOutcome<H> {
  hits: H[];
  /**
   * 有没有因为有效时间动过排序 (降了某条的分，或者问题带了时间)。
   * 动过的话，截到 k 之前的候选池可能太窄：recall 会放宽候选池再排一次。
   */
  adjusted: boolean;
}

/** 给 recall 的命中按有效时间调分，并在需要时把替换链上的旧版本接回来。 */
export async function applyValidity<H extends ValidityHit>(
  env: Env,
  input: {
    namespace: string;
    hits: H[];
    records: Map<string, MemoryApiRecord>;
    query: string;
    now: number;
    history: boolean;
    pastIntent: boolean;
    /** 调用方只要这几类记忆：接回来的旧版本也守这个筛选。 */
    types?: string[];
    /** false = 只调分、贴标签，不顺着替换链找旧版本 (关系扩展的邻居用)。默认 true。 */
    backfill?: boolean;
    /** 接回来的旧版本长什么样，由 recall 决定 (字段和普通命中一样)。 */
    toHit?: (record: MemoryApiRecord, base: H, score: number) => H;
  }
): Promise<ValidityOutcome<H>> {
  const asOf = parseAsOfRange(input.query, input.now);
  const out: H[] = [];
  const seen = new Set(input.hits.map((hit) => hit.id));
  const typeAllowed = (type: string | null | undefined) =>
    !input.types || input.types.length === 0 || (typeof type === "string" && input.types.includes(type));
  let adjusted = asOf !== null;

  // 先算每条命中自己的窗口 (调分前的分是相关性，旧版本沿用它)。
  const chainSeeds: Array<{ hit: H; record: MemoryApiRecord; base: number }> = [];
  for (const hit of input.hits) {
    const record = input.records.get(hit.id);
    if (!record) {
      out.push(hit);
      continue;
    }
    const window = windowOf(record);
    const status = statusOf(window, input.now);
    const base = hit.score;
    const factor = factorFor(window, status, asOf, input.pastIntent);
    if (factor < 1) adjusted = true;
    const annotated = window.known || status !== "current"
      ? { ...hit, score: base * factor, validity: { valid_from: window.fromText, valid_until: window.untilText, status } }
      : hit;
    out.push(annotated);
    // 问历史、问某个时间点、或新版本还没生效 (旧版本此刻还成立)：把旧版本接回来。
    if (input.backfill !== false && input.toHit && record.supersedes_id && (input.history || asOf || status === "upcoming")) {
      chainSeeds.push({ hit, record, base });
    }
  }

  const toHit = input.toHit;
  if (chainSeeds.length > 0 && toHit) {
    // 每条链最多往回走三步；一次查一层，D1 的绑定参数上限内。
    let frontier = chainSeeds.map((seed) => ({ ...seed, successor: seed.record }));
    for (let depth = 0; depth < 3 && frontier.length > 0; depth += 1) {
      frontier = frontier.filter((f) => f.successor.supersedes_id);
      const ids = [...new Set(frontier.flatMap((f) => f.successor.supersedes_id ?? []).filter((id) => !seen.has(id)))];
      if (ids.length === 0) break;
      const rows = await fetchMemoriesWithLifecycleByIds(env.DB, { namespace: input.namespace, ids });
      const byId = new Map(rows.map((row) => [row.record.id, row]));
      const next: typeof frontier = [];
      for (const f of frontier) {
        const row = byId.get(f.successor.supersedes_id ?? "");
        if (!row || seen.has(row.record.id) || row.record.status !== "superseded") continue;
        seen.add(row.record.id);
        const record: MemoryApiRecord = { ...validityRecordOf(row), version_status: "superseded" };
        // 旧版本没写结束时间，就到下一版开始成立 (或写入) 的那天为止。
        const implied = f.successor.valid_as_of ?? f.successor.created_at ?? null;
        // 类型不在筛选里的旧版本不带回来，但链照样往回走 (更早的版本可能是要的类型)。
        if (!typeAllowed(record.type)) {
          next.push({ ...f, successor: record });
          continue;
        }
        const window = windowOf(record, implied);
        const status = statusOf(window, input.now);
        const factor = factorFor(window, status, asOf, input.pastIntent);
        // 只问历史、没给时间时，旧版本排在新版本后面。
        const score = f.base * (asOf || status === "current" ? factor : 0.9 * factor);
        const hit = toHit(record, f.hit, score);
        out.push({ ...hit, validity: { valid_from: window.fromText, valid_until: window.untilText, status } });
        next.push({ ...f, successor: record });
      }
      frontier = next;
    }
  }
  return { hits: out, adjusted };
}

/** 关系扩展带回来的邻居：按有效时间调分、贴标签 (不找旧版本)。查不到侧车的原样返回。 */
export async function applyValidityToNeighbors<H extends ValidityHit>(
  env: Env,
  input: { namespace: string; hits: H[]; query: string; now: number; pastIntent: boolean }
): Promise<H[]> {
  if (input.hits.length === 0) return input.hits;
  const rows = await fetchMemoriesWithLifecycleByIds(env.DB, { namespace: input.namespace, ids: input.hits.map((hit) => hit.id) });
  const outcome = await applyValidity(env, {
    namespace: input.namespace,
    hits: input.hits,
    records: new Map(rows.map((row) => [row.record.id, validityRecordOf(row)])),
    query: input.query,
    now: input.now,
    history: false,
    pastIntent: input.pastIntent,
    backfill: false
  });
  return outcome.hits;
}

function parseIds(raw: unknown): string[] {
  if (typeof raw !== "string") return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/** 注入给模型时的前缀，让它知道这条是什么时候成立的。窗口未知时为空。 */
export function validityLabel(validity: HitValidity | undefined): string {
  if (!validity) return "";
  const day = (text: string | null) => (text ? text.slice(0, 10) : "");
  if (validity.status === "upcoming") return `[${day(validity.valid_from)} 起] `;
  if (validity.status === "ended") {
    return validity.valid_from
      ? `[${day(validity.valid_from)} 至 ${day(validity.valid_until)}，已不成立] `
      : `[${day(validity.valid_until)} 起已不成立] `;
  }
  return validity.valid_until ? `[到 ${day(validity.valid_until)} 为止] ` : "";
}
