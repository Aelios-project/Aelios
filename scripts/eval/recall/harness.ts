// 召回回归评测：把题库里的记忆写进一个本地 D1 (node:sqlite + 全部迁移)，
// 走真实的写入路径 (upsertMemoryByFactKey / supersedeMemory / insertMemoryRelation)
// 和真实的召回管线 (runRecall)，按 LongMemEval 的五类能力打分。
//
// 本地模式不调任何模型：向量和重排用确定性的替身 (问题里的字和二字词有多少出现在记忆里)，
// 所以分数衡量的是管线逻辑 (混合检索、版本、地板、意图、关系扩展、有效时间)，
// 不是 bge-m3 / bge-reranker 的语义能力。真实模型的分数用远端模式跑 (见 README)。

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { supersedeMemory, upsertMemoryByFactKey } from "../../../src/db/v2/memories";
import { insertMemoryRelation } from "../../../src/db/v2/relations";
import { runRecall } from "../../../src/memory/v2/recall";
import type { Env } from "../../../src/types";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");

export const CATEGORIES = ["extraction", "multi_session", "knowledge_update", "temporal", "abstention"] as const;
export type Category = (typeof CATEGORIES)[number];

export interface SeedMemory {
  key: string;
  type: string;
  content: string;
  at: string;
  fact_key?: string;
  supersedes?: string;
  rewrites?: string;
  valid_as_of?: string;
  /** 事实不再成立的那天 (不含)。 */
  valid_until?: string;
}

export interface SeedRelation {
  src: string;
  dst: string;
  type: string;
  weight?: number;
}

export interface Expectation {
  /** Must be the first hit. */
  top?: string;
  /** Must all appear in the hits. */
  all?: string[];
  /** Must not appear in the hits. */
  none?: string[];
  /** Nothing should come back. */
  empty?: boolean;
}

export interface EvalCase {
  id: string;
  category: Category;
  query: string;
  recent?: string[];
  include_history?: boolean;
  expect: Expectation;
}

export interface Dataset {
  now: string;
  memories: SeedMemory[];
  relations: SeedRelation[];
  cases: EvalCase[];
}

export interface CaseResult {
  id: string;
  category: Category;
  query: string;
  pass: boolean;
  skipped?: string;
  reasons: string[];
  hits: string[];
  /** Share of expected keys that came back (cases with top/all). */
  recall: number | null;
  /** 1 / rank of the first expected key (cases with top/all). */
  rr: number | null;
  /** Hits that no expectation asked for. */
  noise: number;
}

export interface CategorySummary {
  category: Category;
  cases: number;
  passed: number;
  skipped: number;
  recall: number | null;
  mrr: number | null;
  noise: number;
}

export function loadDataset(path = join(here, "dataset.json")): Dataset {
  return JSON.parse(readFileSync(path, "utf8")) as Dataset;
}

// ---------------------------------------------------------------------------
// 确定性模型替身
// ---------------------------------------------------------------------------

// 虚词和疑问词，不算内容重合。
const STOP = new Set(
  "我你他她它的了是吗呢吧啊呀么什哪儿那这个些一都也就还在有和与及跟要会能可得着过把被让给怎样多少几谁啥"
);
const CJK = /[㐀-鿿]/;

function contentChars(text: string): Set<string> {
  const out = new Set<string>();
  for (const ch of text) if (CJK.test(ch) && !STOP.has(ch)) out.add(ch);
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) out.add(word);
  return out;
}

function bigrams(text: string): Set<string> {
  const out = new Set<string>();
  const chars = [...text];
  for (let i = 0; i + 1 < chars.length; i += 1) {
    const a = chars[i]!;
    const b = chars[i + 1]!;
    if (!CJK.test(a) || !CJK.test(b)) continue;
    if (STOP.has(a) && STOP.has(b)) continue;
    out.add(a + b);
  }
  return out;
}

function overlap(query: Set<string>, text: Set<string>): number {
  if (query.size === 0) return 0;
  let hit = 0;
  for (const token of query) if (text.has(token)) hit += 1;
  return hit / query.size;
}

/** Stand-in for bge-reranker: half bigram recall, half content-character recall, 0..1. */
// 问题里的时间说法 ("2025年底"、"去年10月") 只决定问的是哪段时间，不该拉低和正文的相关性；
// 真实模型基本不受影响，替身是数字面的，所以先拿掉。时间由召回的有效时间那一步处理。
const DATE_PHRASE = /\d{4}年(?:\d{1,2}月(?:\d{1,2}[日号])?)?(?:年底|年末|年初|年中|上半年|下半年|底|末|初)?|(?:前年|去年|明年)(?:\d{1,2}月|年底|年初|底|初)?|(?:上|下)个?月|\d{4}-\d{1,2}-\d{1,2}/g;

export function fakeRerankScore(query: string, context: string): number {
  query = query.replace(DATE_PHRASE, " ");
  return 0.5 * overlap(bigrams(query), bigrams(context)) + 0.5 * overlap(contentChars(query), contentChars(context));
}

// 真实 bge-m3 的余弦大多落在 0.3–0.8：不相干的句子也有 0.3 上下。替身照这个量程给分，
// 这样 keepGroundedHits 的 0.5「强相似」线和 MEMORY_MIN_SCORE 的含义跟线上一致。
const VECTOR_FLOOR = 0.3;
const textOfVector = new WeakMap<number[], string>();

/** Stand-in for bge-m3. The vector only carries its text; the fake index scores text against text. */
export function fakeEmbedding(text: string): number[] {
  const vector = [0, 0, 0, 0];
  textOfVector.set(vector, text);
  return vector;
}

export function fakeVectorScore(query: string, content: string): number {
  return VECTOR_FLOOR + (1 - VECTOR_FLOOR) * fakeRerankScore(query, content);
}

interface StoredVector {
  id: string;
  namespace?: string;
  values: number[];
  metadata?: Record<string, unknown>;
}

function matchesFilter(metadata: Record<string, unknown>, filter: Record<string, unknown> | undefined): boolean {
  if (!filter) return true;
  return Object.entries(filter).every(([field, wanted]) => {
    const value = metadata[field];
    if (wanted && typeof wanted === "object" && "$in" in (wanted as Record<string, unknown>)) {
      return ((wanted as { $in: unknown[] }).$in).includes(value);
    }
    return value === wanted;
  });
}

function fakeVectorize() {
  const store = new Map<string, StoredVector>();
  return {
    async upsert(vectors: StoredVector[]) {
      for (const vector of vectors) store.set(vector.id, vector);
      return { mutationId: "local" };
    },
    async query(
      vector: number[],
      options: { topK?: number; namespace?: string; filter?: Record<string, unknown>; returnMetadata?: boolean }
    ) {
      const matches = [...store.values()]
        .filter((item) => !options.namespace || item.namespace === options.namespace)
        .filter((item) => matchesFilter(item.metadata ?? {}, options.filter))
        .map((item) => ({
          id: item.id,
          score: fakeVectorScore(textOfVector.get(vector) ?? "", String(item.metadata?.content ?? "")),
          metadata: item.metadata
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, options.topK ?? 10);
      return { matches, count: matches.length };
    },
    async getByIds(ids: string[]) {
      return ids.flatMap((id) => (store.has(id) ? [store.get(id)!] : []));
    },
    async deleteByIds(ids: string[]) {
      for (const id of ids) store.delete(id);
      return { mutationId: "local" };
    }
  };
}

function fakeAi() {
  return {
    async run(model: string, input: { text?: string[]; query?: string; contexts?: Array<{ text: string }> }) {
      if (model.includes("reranker")) {
        const query = input.query ?? "";
        return {
          response: (input.contexts ?? []).map((context, id) => ({ id, score: fakeRerankScore(query, context.text) }))
        };
      }
      if (Array.isArray(input.text)) return { data: input.text.map(fakeEmbedding) };
      throw new Error(`eval: no stand-in for model ${model}`);
    }
  };
}

// ---------------------------------------------------------------------------
// 本地 D1 (node:sqlite，跑全部迁移)
// ---------------------------------------------------------------------------

const D1_MAX_BOUND_PARAMETERS = 100;

function sqliteD1() {
  const sqlite = new DatabaseSync(":memory:");
  const dir = join(repoRoot, "migrations");
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(join(dir, file), "utf8"));
  }
  function prepare(sql: string) {
    const statement = sqlite.prepare(sql);
    let args: SQLInputValue[] = [];
    const query = {
      bind(...values: SQLInputValue[]) {
        // D1 refuses a query with more than 100 bound parameters; SQLite allows far more.
        if (values.length > D1_MAX_BOUND_PARAMETERS) {
          throw new Error(`D1_ERROR: too many SQL variables (${values.length} > ${D1_MAX_BOUND_PARAMETERS})`);
        }
        args = values.map((v) => v ?? null);
        return query;
      },
      async first<T>() {
        return (statement.get(...args) ?? null) as T | null;
      },
      async all<T>() {
        return { results: statement.all(...args) as T[] };
      },
      async run() {
        const meta = statement.run(...args);
        return { meta: { changes: Number(meta.changes) } };
      },
      execute() {
        if (statement.columns().length) return { results: statement.all(...args) };
        const meta = statement.run(...args);
        return { meta: { changes: Number(meta.changes) } };
      }
    };
    return query;
  }
  const db = {
    prepare,
    async batch(queries: ReturnType<typeof prepare>[]) {
      sqlite.exec("BEGIN");
      try {
        const results = queries.map((q) => q.execute());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    }
  };
  return { sqlite, db: db as unknown as D1Database };
}

export const EVAL_NAMESPACE = "eval";

export interface LocalWorld {
  env: Env;
  /** Every version's text → dataset key (revision hits carry the old text, not an id we know). */
  keyByContent: Map<string, string>;
  keyById: Map<string, string>;
  close(): void;
}

/** Build a fresh in-memory deployment and write the dataset through the real write paths. */
export async function buildLocalWorld(dataset: Dataset, overrides: Record<string, string> = {}): Promise<LocalWorld> {
  const { sqlite, db } = sqliteD1();
  const env = {
    DB: db,
    AI: fakeAi(),
    VECTORIZE: fakeVectorize(),
    RECALL_WEEK_BLOCKS: "false",
    ...overrides
  } as unknown as Env;

  const idByKey = new Map<string, string>();
  const keyById = new Map<string, string>();
  const keyByContent = new Map<string, string>();
  const factKeyByKey = new Map<string, string>();
  const ordered = [...dataset.memories].sort((a, b) => a.at.localeCompare(b.at));
  const silence = console.warn;
  console.warn = () => {};
  try {
    for (const memory of ordered) {
      const createdAt = `${memory.at}T12:00:00.000Z`;
      keyByContent.set(memory.content, memory.key);
      if (memory.supersedes) {
        const oldId = idByKey.get(memory.supersedes);
        if (!oldId) throw new Error(`${memory.key}: supersedes unknown or later key ${memory.supersedes}`);
        const { newId } = await supersedeMemory(env, {
          namespace: EVAL_NAMESPACE,
          oldId,
          newContent: memory.content,
          newType: memory.type,
          newFactKey: memory.fact_key ?? null,
          validAsOf: memory.valid_as_of ?? null,
          validUntil: memory.valid_until ?? null,
          source: "dream",
          createdAt
        });
        idByKey.set(memory.key, newId);
        keyById.set(newId, memory.key);
        factKeyByKey.set(memory.key, memory.fact_key ?? factKeyByKey.get(memory.supersedes) ?? "");
        continue;
      }
      const factKey = memory.rewrites ? factKeyByKey.get(memory.rewrites) : memory.fact_key;
      if (!factKey) throw new Error(`${memory.key}: needs fact_key (or rewrites an earlier key)`);
      const { id } = await upsertMemoryByFactKey(env, {
        namespace: EVAL_NAMESPACE,
        factKey,
        type: memory.type,
        content: memory.content,
        source: "dream",
        validAsOf: memory.valid_as_of ?? null,
        validUntil: memory.valid_until ?? null,
        createdAt
      });
      idByKey.set(memory.key, id);
      keyById.set(id, memory.key);
      factKeyByKey.set(memory.key, factKey);
    }
    for (const relation of dataset.relations) {
      const srcId = idByKey.get(relation.src);
      const dstId = idByKey.get(relation.dst);
      if (!srcId || !dstId) throw new Error(`relation ${relation.src}->${relation.dst}: unknown key`);
      await insertMemoryRelation(db, {
        srcId,
        dstId,
        relType: relation.type,
        weight: relation.weight,
        createdBy: "dream"
      });
    }
  } finally {
    console.warn = silence;
  }
  return { env, keyByContent, keyById, close: () => sqlite.close() };
}

// ---------------------------------------------------------------------------
// 打分
// ---------------------------------------------------------------------------

export function scoreCase(testCase: EvalCase, hits: string[]): CaseResult {
  const { expect } = testCase;
  const reasons: string[] = [];
  if (expect.top && hits[0] !== expect.top) reasons.push(`top: wanted ${expect.top}, got ${hits[0] ?? "nothing"}`);
  for (const key of expect.all ?? []) if (!hits.includes(key)) reasons.push(`missing ${key}`);
  for (const key of expect.none ?? []) if (hits.includes(key)) reasons.push(`should not return ${key}`);
  if (expect.empty && hits.length > 0) reasons.push(`should abstain, returned ${hits.join(", ")}`);

  const wanted = [...new Set([...(expect.top ? [expect.top] : []), ...(expect.all ?? [])])];
  const found = wanted.filter((key) => hits.includes(key));
  const firstRank = hits.findIndex((key) => wanted.includes(key));
  return {
    id: testCase.id,
    category: testCase.category,
    query: testCase.query,
    pass: reasons.length === 0,
    reasons,
    hits,
    recall: wanted.length ? found.length / wanted.length : null,
    rr: wanted.length ? (firstRank >= 0 ? 1 / (firstRank + 1) : 0) : null,
    noise: hits.filter((key) => !wanted.includes(key)).length
  };
}

function mean(values: number[]): number | null {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

export function summarize(results: CaseResult[]): CategorySummary[] {
  return CATEGORIES.map((category) => {
    const rows = results.filter((r) => r.category === category);
    const ran = rows.filter((r) => !r.skipped);
    return {
      category,
      cases: rows.length,
      passed: ran.filter((r) => r.pass).length,
      skipped: rows.length - ran.length,
      recall: mean(ran.flatMap((r) => (r.recall === null ? [] : [r.recall]))),
      mrr: mean(ran.flatMap((r) => (r.rr === null ? [] : [r.rr]))),
      noise: mean(ran.map((r) => r.noise)) ?? 0
    };
  });
}

export interface RunOptions {
  k?: number;
  env?: Record<string, string>;
  only?: (testCase: EvalCase) => boolean;
}

/** Run every case against a fresh local world. */
export async function runLocal(dataset: Dataset, options: RunOptions = {}): Promise<CaseResult[]> {
  const world = await buildLocalWorld(dataset, options.env);
  const results: CaseResult[] = [];
  const silence = { error: console.error, warn: console.warn };
  console.error = () => {};
  console.warn = () => {};
  try {
    for (const testCase of dataset.cases) {
      if (options.only && !options.only(testCase)) continue;
      const result = await runRecall(world.env, {
        namespace: EVAL_NAMESPACE,
        query: testCase.query,
        recent: testCase.recent,
        k: options.k ?? 5,
        include_history: testCase.include_history,
        skip_inject_mark: true,
        attach_week_blocks: false,
        now: dataset.now
      });
      const hits = result.hits
        .filter((hit) => hit.source_layer !== "glossary")
        .map((hit) => world.keyByContent.get(hit.content) ?? world.keyById.get(hit.id) ?? `?${hit.id}`);
      results.push(scoreCase(testCase, [...new Set(hits)]));
    }
  } finally {
    console.error = silence.error;
    console.warn = silence.warn;
    world.close();
  }
  return results;
}

// ---------------------------------------------------------------------------
// 远端模式：对一个已部署的 Aelios 跑同一套题 (真实 bge-m3 + 重排)
// 只写进一个单独的 namespace，跑完删掉自己写的记忆。
// ---------------------------------------------------------------------------

export interface RemoteOptions extends RunOptions {
  baseUrl: string;
  apiKey: string;
  namespace: string;
  keep?: boolean;
  log?: (line: string) => void;
  /** 测试用：换掉网络请求。 */
  fetchImpl?: typeof fetch;
}

/** Same name as src/utils/request.ts REQUIRE_NAMESPACE_HEADER. */
const REQUIRE_NAMESPACE_HEADER = "x-aelios-require-namespace";

/** 远端评测只写进这个前缀开头的空间；别的名字直接拒绝。 */
export const REMOTE_NAMESPACE_PREFIX = "eval-recall-";

async function call(options: RemoteOptions, method: string, path: string, body?: unknown) {
  const response = await (options.fetchImpl ?? fetch)(new URL(path, options.baseUrl), {
    method,
    // 每个请求都要求服务端只在点名的空间里做：key 用不了这个空间就 409，不退回它绑定的空间。
    headers: {
      authorization: `Bearer ${options.apiKey}`,
      "content-type": "application/json",
      [REQUIRE_NAMESPACE_HEADER]: "1"
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (!response.ok) throw new Error(`${method} ${path} → HTTP ${response.status}: ${text.slice(0, 200)}`);
  return { status: response.status, ...(json as { data?: unknown }) };
}

/**
 * 写入之前确认这个 key 真的在用评测自己的空间：
 * 空间名必须以 eval-recall- 开头；GET /v1/memories 回报的实际空间必须就是它 (绑死空间的 key
 * 会回报它自己的空间)；这个空间还得是空的。服务端不回报实际空间 (旧版本) 就不跑，不靠"列表为空"猜。
 */
export async function checkRemoteNamespace(options: RemoteOptions): Promise<void> {
  if (!options.namespace.startsWith(REMOTE_NAMESPACE_PREFIX)) {
    throw new Error(`remote eval only writes into a namespace that starts with "${REMOTE_NAMESPACE_PREFIX}"; got "${options.namespace}"`);
  }
  const listing = await call(options, "GET", `/v1/memories?namespace=${encodeURIComponent(options.namespace)}&limit=1`);
  const actual = (listing as { namespace?: unknown }).namespace;
  if (typeof actual !== "string") {
    throw new Error("this Aelios does not report which namespace a key reads; update it before running the remote eval");
  }
  if (actual !== options.namespace) {
    throw new Error(`this API key cannot choose a namespace (it reads "${actual}"); stopping before any write`);
  }
  if (Array.isArray(listing.data) && listing.data.length > 0) {
    throw new Error(`namespace "${options.namespace}" is not empty; pick a new one (the default is a fresh eval-recall-<timestamp>)`);
  }
}

export async function runRemote(dataset: Dataset, options: RemoteOptions): Promise<CaseResult[]> {
  const log = options.log ?? (() => {});
  await checkRemoteNamespace(options);
  // 这一趟自己写的记录 → 写入回报的实际空间。清理只删这些，按它们真正所在的空间删，别的一概不碰。
  const created = new Map<string, string>();
  const keyByContent = new Map<string, string>();
  const factKeyByKey = new Map<string, string>();
  const ordered = [...dataset.memories].sort((a, b) => a.at.localeCompare(b.at));
  // 每趟一个新的 fact_key 前缀，撞不上任何已有记录，写入只会新建或改写这一趟自己的记录。
  const runId = crypto.randomUUID().slice(0, 8);
  // 写进了别的空间 (不该发生：写入前已经核对过) 就不管 --keep，一律删掉自己写的。
  let strayed = false;
  let failure: unknown;
  try {
    for (const memory of ordered) {
      keyByContent.set(memory.content, memory.key);
      // REST 没有 supersede 入口：替换和改写都走同 fact_key 再写一次 (原地改写，旧文进修订表)。
      const base = memory.supersedes ?? memory.rewrites;
      const factKey = memory.fact_key ?? (base ? factKeyByKey.get(base) : undefined);
      if (!factKey) throw new Error(`${memory.key}: no fact_key`);
      factKeyByKey.set(memory.key, factKey);
      const response = await call(options, "POST", "/v1/memories", {
        namespace: options.namespace,
        fact_key: `eval:${runId}:${factKey}`,
        type: memory.type,
        content: memory.content,
        source: "eval",
        ...(memory.valid_as_of ? { valid_as_of: memory.valid_as_of } : {}),
        ...(memory.valid_until ? { valid_until: memory.valid_until } : {})
      });
      const data = response.data as { id?: string; namespace?: string } | undefined;
      // 201 = 这一趟新建的，记下来；200 = 改写已有的，只许是这一趟自己写过的那条。
      if (response.status === 201 && data?.id) created.set(data.id, data.namespace ?? options.namespace);
      if (!data?.id || !created.has(data.id)) {
        throw new Error(`a write changed a record this run did not create (${data?.id ?? "no id"}); stopping and leaving it alone`);
      }
      if (data.namespace !== options.namespace) {
        strayed = true;
        throw new Error(
          `this API key cannot choose a namespace (wrote into "${data.namespace}"); stopping so the eval does not touch real memories`
        );
      }
    }
    log(`seeded ${ordered.length} memories into namespace ${options.namespace}`);

    const results: CaseResult[] = [];
    for (const testCase of dataset.cases) {
      if (options.only && !options.only(testCase)) continue;
      const response = await call(options, "POST", "/v1/memory/recall", {
        namespace: options.namespace,
        query: testCase.query,
        k: options.k ?? 5,
        ...(testCase.include_history ? { include_history: true } : {})
      });
      const rows = (response.data as Array<{ content: string; source_layer?: string }> | undefined) ?? [];
      const hits = rows
        .filter((row) => row.source_layer !== "glossary")
        .map((row) => keyByContent.get(row.content.replace(/^\[历史版本\] /, "")) ?? `?${row.content.slice(0, 12)}`);
      results.push(scoreCase(testCase, [...new Set(hits)]));
    }
    return results;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (!options.keep || strayed) {
      // 只按真正删掉的条数记；404 或别的失败都单独报出来，不算删除成功。
      const failed: string[] = [];
      let deleted = 0;
      for (const [id, namespace] of created) {
        try {
          await call(options, "DELETE", `/v1/memories/${encodeURIComponent(id)}?namespace=${encodeURIComponent(namespace)}`);
          deleted += 1;
        } catch (error) {
          failed.push(id);
          log(`cleanup failed for ${id} in namespace ${namespace}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      log(`deleted ${deleted} of ${created.size} eval memories`);
      if (failed.length > 0) {
        const message = `cleanup left ${failed.length} eval memories behind (${failed.join(", ")}); delete them by hand`;
        log(message);
        // 跑分本身成功时，把清理失败当成这一趟的失败；已经在报别的错时不盖掉它。
        if (failure === undefined) throw new Error(message);
      }
    }
  }
}
