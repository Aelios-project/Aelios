import { authenticate } from "../auth/apiKey";
import { markMemoriesInjected, listPrecious, matchGlossary } from "../db/v2";
import { readDreamTimeZone } from "../memory/dreamEnv";
import { recallInjectionBudget } from "../memory/filter";
import { fetchMissingAnchorMemories, findLexicalAnchorTerms, matchAnchorTerm } from "../memory/lexicalAnchor";
import { meetingDayNote } from "../memory/meetingDay";
import { isEvidenceQuery, isPreciousRelevant, isTemporalQuery, selectRelevantPrecious, shapeRecallQuery } from "../memory/queryShape";
import { orderCurrentStateSurface } from "../memory/currentState/surface";
import { selectRecall } from "../memory/recallSelector";
import { searchQuotes } from "../memory/quotes";
import { assembleRecallSurface, type SurfaceEntry } from "../memory/surface";
import { buildCoreFingerprint, runRecall, type RecallHit } from "../memory/v2/recall";
import type { Env } from "../types";
import { newId } from "../utils/ids";
import { parseStringArray } from "../utils/parse";
import { nowIso } from "../utils/time";
import { cleanMessageText } from "../utils/sanitize";
import { codingClient, codingSpeech, recallWords } from "./coding";
import { assistantNameOf, findIdentity, identityNamespace, identityReadNamespaces, isMainModel, loadConfig, type GatewayConfig, type Identity, type Protocol } from "./config";
import { classifyTurn, hasServerState, inputItems, recentHumanTexts, validateBody, visibleText, type Body, type Turn } from "./protocol";
import { RequestContractError } from "./request";
import { dispatchExchange, persistExchange, persistHumanUtterance, observeResponse, prepareExchange, settleExchange, type GatewayExchange, type OutputCollector } from "./record";
import { callGatewayUpstream, prepareGatewayRequest, UpstreamRouteError, type PreparedRequest } from "./upstream";
import { validityLabel } from "../memory/validity";

export function gatewayError(protocol: Protocol, message: string, status: number): Response {
  const type = status === 401 ? "authentication_error" : status >= 500 ? "api_error" : "invalid_request_error";
  return Response.json(protocol === "messages" ? { type: "error", error: { type, message } } : { error: { type, message } }, { status });
}

function memoryKind(source: string | null | undefined, type: string, authoredBy?: string | null): string {
  if (source === "remember_now" || authoredBy) return "authored";
  if (source === "dream" || source === "judge" || source === "extract") return "distilled";
  return type;
}

type InjectedMemory = { namespace: string; id: string };
type RecallPatch = { text: string; memories: InjectedMemory[] };

export async function recordMemoryInjection(env: Env, turnId: string, memories: InjectedMemory[]): Promise<void> {
  const byNamespace = new Map<string, string[]>();
  for (const { namespace, id } of memories) {
    const ids = byNamespace.get(namespace) ?? [];
    ids.push(id);
    byNamespace.set(namespace, ids);
  }
  await Promise.all([...byNamespace].map(([namespace, ids]) => markMemoriesInjected(env.DB, { namespace, ids, turnId })));
}

export async function recallPatch(
  env: Env,
  identity: Identity,
  rawQuery: string,
  ctx: ExecutionContext,
  rawRecent: string[] = [],
  options: { excludeMessageIds?: string[]; recallId?: string; excludeVisibleIn?: string; turnId?: string; awaitReceipt?: boolean } = {}
): Promise<RecallPatch> {
  const namespace = identityNamespace(identity);
  const namespaces = identityReadNamespaces(identity);
  const recallId = options.recallId ?? newId("rcl");
  const query = cleanMessageText(rawQuery);
  const recent = rawRecent.map((text) => cleanMessageText(text)).filter(Boolean);
  if (!query) {
    console.log("gateway recall decision", { recall_id: recallId, identity: identity.slug, injected: 0,
      reason: "no_user_speech" });
    return { text: "", memories: [] };
  }
  const shaped = shapeRecallQuery({ query, recent });
  const budget = recallInjectionBudget(env);
  const evidence = isEvidenceQuery(query);
  const temporal = isTemporalQuery(query);
  if (budget.maxItems === 0 || namespaces.length === 0) {
    console.log("gateway recall decision", { recall_id: recallId, identity: identity.slug, injected: 0,
      reason: namespaces.length ? "budget_zero" : "no_read_spaces" });
    return { text: "", memories: [] };
  }

  const spaces = await Promise.allSettled(namespaces.map(async (namespace) => {
    const anchorQuery = shaped.thin ? [query, ...recent].filter(Boolean).join("\n") : query;
    const [precious, glossaryRows] = await Promise.all([
      listPrecious(env.DB, { namespace, limit: 80 }),
      matchGlossary(env.DB, { namespace, query: anchorQuery })
    ]);
    const anchorTerms = await findLexicalAnchorTerms(env.DB, { namespace, query: anchorQuery, glossaryRows });
    const spaceShaped = anchorTerms.length
      ? shapeRecallQuery({ query, recent, priorityTokens: anchorTerms })
      : shaped;
    const relevantPrecious = selectRelevantPrecious(precious, spaceShaped.lexicalTokens);
    const [recall, quotes] = await Promise.all([
      runRecall({ ...env, ENABLE_MEMORY_RERANKER: "false" }, {
        namespace,
        query,
        recent,
        k: 12,
        core_fingerprint: buildCoreFingerprint([]),
        grounded: false,
        attach_week_blocks: temporal,
        assistant_name: assistantNameOf(identity),
        ...(anchorTerms.length ? { priorityTokens: anchorTerms } : {})
      }),
      evidence
        ? searchQuotes(env.DB, {
            namespace,
            query,
            tokens: spaceShaped.lexicalTokens,
            limit: 4,
            excludeIds: options.excludeMessageIds,
            excludeVisibleIn: options.excludeVisibleIn
          })
        : Promise.resolve([])
    ]);

    const weekBlocks = temporal
      ? recall.week_blocks.filter((block) =>
        isPreciousRelevant(`${block.week} ${block.title} ${block.summary}`, spaceShaped.lexicalTokens)
      )
      : [];

    const existingMemoryIds = new Set(recall.hits.map(hit => hit.id));
    const missingAnchors = anchorTerms.length
      ? await fetchMissingAnchorMemories(env.DB, {
          namespace,
          anchorTerms,
          existingContents: [
            ...recall.hits.map(hit => hit.content),
            ...relevantPrecious.map(p => p.content),
            ...recall.glossary_hits.map(p => `${p.term}: ${p.definition}`)
          ],
          existingIds: existingMemoryIds
        })
      : [];
    const regularHits: RecallHit[] = [
      ...recall.hits,
      ...missingAnchors.map((row): RecallHit => ({
        id: row.id,
        content: row.content,
        type: row.type,
        score: 0.1,
        source_layer: "memory",
        source: row.source ?? null,
        backed: true,
        kind: "memory",
        authored_by: row.authored_by ?? null,
        response_tendency: row.response_tendency ?? null,
        recorded_date: row.created_at ?? null,
        event_date: null,
        fact_key: row.fact_key ?? null,
        source_message_ids: parseStringArray(row.source_message_ids)
      }))
    ];
    const quoteEntries = quotes.map(hit => ({
      kind: "quote", content: hit.content, id: hit.id, sourceIds: hit.source_ids,
      speaker: hit.role, recordedDate: hit.created_at
    }));
    const droppedPrecious = precious
      .filter((row) => !relevantPrecious.some((kept) => kept.id === row.id))
      .slice(0, 12);
    const withAnchor = (entry: SurfaceEntry): SurfaceEntry => {
      if (entry.kind === "impression") return { ...entry, namespace };
      const anchorTerm = entry.anchorTerm ?? matchAnchorTerm(entry.content, anchorTerms);
      return { ...entry, namespace, ...(anchorTerm ? { anchorTerm } : {}) };
    };
    const glossaryAliasByTerm = new Map(glossaryRows.map(row => [row.term, matchAnchorTerm(`${row.term} ${row.definition}`, anchorTerms) ?? row.term]));
    const entries: SurfaceEntry[] = [
      ...quoteEntries,
      ...relevantPrecious.map(p => ({ kind: "precious", content: p.content, id: p.id, recordedDate: p.created_at })),
      ...recall.glossary_hits.map(p => ({
        kind: "glossary",
        id: `glossary:${p.term}`,
        content: `${p.term}: ${p.definition}`,
        anchorTerm: glossaryAliasByTerm.get(p.term) ?? p.term
      })),
      ...regularHits.map(p => ({
        kind: memoryKind(p.source, p.type, p.authored_by), content: validityLabel(p.validity) + p.content, id: p.id,
        sourceIds: p.source_message_ids, factKey: p.fact_key,
        recordedDate: p.recorded_date, eventDate: p.event_date, currentState: p.current_state
      })),
      ...weekBlocks.map(p => ({ kind: "impression", id: `week:${p.week}`, content: `${p.week}: ${p.summary}` }))
    ].map(withAnchor);
    return { namespace, entries, relevantPrecious, quotes, regularHits, weekBlocks, droppedPrecious, anchorTerms, tokens: spaceShaped.lexicalTokens };
  }));
  const available = spaces.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
  const failedNamespaces = namespaces.filter((_, i) => spaces[i].status === "rejected");
  if (!available.length) throw new Error("All configured recall spaces are unavailable");
  // Round-robin both sources and spaces before ONE global decision and budget.
  const entries: SurfaceEntry[] = [];
  const ordinary = new Set(["precious", "glossary", "quote", "impression"]);
  const categories = evidence ? ["regular", "quote", "precious", "glossary", "impression"]
    : ["regular", "precious", "glossary", "impression"];
  const lists = categories.flatMap(kind => available.map(space => space.entries.filter(entry =>
    kind === "regular" ? !ordinary.has(entry.kind) : entry.kind === kind)));
  for (let i = 0; i < Math.max(0, ...lists.map(list => list.length)); i++) {
    for (const list of lists) if (list[i]) entries.push(list[i]);
  }
  const selection = await selectRecall(env, {
    query, recent, visible: options.excludeVisibleIn, entries, maxItems: budget.maxItems
  });
  const assembled = assembleRecallSurface(orderCurrentStateSurface(selection.entries), {
    budget: identity.maxMemoryChars || 6000,
    maxItems: budget.maxItems,
    maxChars: budget.maxChars
  });

  const backed = new Map(available.map(space => [space.namespace,
    new Set(space.regularHits.filter(hit => hit.backed && hit.source_layer === "memory").map(hit => hit.id))]));
  const memories = assembled.entries.flatMap(({ id, namespace }) => id && namespace && backed.get(namespace)?.has(id)
    ? [{ namespace, id }] : []);

  const explain = {
    recall_id: recallId,
    identity: identity.slug,
    write_namespace: namespace,
    read_namespaces: namespaces,
    failed_namespaces: failedNamespaces,
    query: query.slice(0, 80),
    tokens: [...new Set([
      ...available.flatMap(s => s.anchorTerms),
      ...available.flatMap(s => s.tokens),
      ...shaped.lexicalTokens
    ])].slice(0, 12),
    thin: shaped.thin,
    evidence,
    channels: {
      precious_selected: available.reduce((n, s) => n + s.relevantPrecious.length, 0),
      quotes: available.reduce((n, s) => n + s.quotes.length, 0),
      regular_hits: available.reduce((n, s) => n + s.regularHits.length, 0),
      week_blocks: available.reduce((n, s) => n + s.weekBlocks.length, 0),
      candidates: entries.length
    },
    selection: { status: selection.status, model: selection.model, reason: selection.reason,
      threshold: selection.threshold, elapsed_ms: selection.elapsedMs },
    decisions: selection.decisions.map(decision => ({ ...decision,
      injected: assembled.entries.some(entry => entry.id === decision.id && entry.namespace === decision.namespace && entry.kind === decision.kind)
    })),
    items: assembled.entries.map((entry) => ({
      id: entry.id ?? null,
      source_ids: entry.sourceIds,
      namespace: entry.namespace,
      kind: entry.kind,
      reason: entry.anchorTerm
        ? "lexical_anchor_selected"
        : entry.kind === "quote"
          ? "quote_excerpt"
          : entry.kind === "precious"
            ? "precious_lexical"
            : entry.kind === "authored"
              ? "authored_verbatim"
              : entry.exact
                ? "exact_window"
                : "recall_hit",
      ...(entry.anchorTerm ? { anchor_term: entry.anchorTerm } : {}),
      window: entry.window ?? null,
      purpose: entry.purpose ?? null
    })),
    excluded: [
      ...available.flatMap(s => s.droppedPrecious.map(row => ({ id: row.id, namespace: s.namespace, reason: "precious_not_relevant" })))
    ].slice(0, 24),
    injected: assembled.entries.length,
    kinds: assembled.entries.map((entry) => entry.kind),
    budget: { maxItems: budget.maxItems, maxChars: budget.maxChars }
  };
  console.log("gateway recall decision", explain);
  // Keep the text that actually fit in the prompt in the owner's history.
  const stored = { ...explain, injection_turn: options.turnId, memories, items: explain.items.map((item, i) => ({
    ...item, excerpt: assembled.entries[i].content
  })) };
  const receipt = env.DB.prepare(
      `INSERT INTO memory_events (id, namespace, event_type, memory_id, payload_json, created_at)
       VALUES (?, ?, 'recall_explain', NULL, ?, ?)`
    ).bind(recallId, namespace, JSON.stringify(stored), nowIso())
      .run().catch(() => console.error("gateway recall explain persist failed"));
  if (options.awaitReceipt) await receipt;
  else ctx.waitUntil(receipt);
  return { text: assembled.text, memories };
}
/**
 * A filtered work step with nothing to keep adds no rows when complete and only
 * closes an earlier failed try of the same request; failed or cut off, it is written at once instead
 * of queued, so that a quick retry finds the row to close.
 */
export async function recordExchange(env: Env, exchange: GatewayExchange, filterCode: boolean): Promise<boolean> {
  if (filterCode && exchange.kind !== "human" && !exchange.assistantText) {
    if (exchange.completion === "complete") {
      await settleExchange(env, exchange);
      return false;
    }
    await persistExchange(env, exchange);
  } else {
    await dispatchExchange(env, exchange);
  }
  return true;
}

export interface RecallOutcome { memory: string; patch: string; remember: string; memories: InjectedMemory[] }

/**
 * A main-model turn that a person said: optionally keep their words at once, then recall for them.
 * The gateway always persists; POST /v1/hook/recall requires the caller's recording consent.
 * `memory` and `remember` use the values of the x-aelios-memory and x-aelios-remember headers.
 */
export async function rememberAndRecall(env: Env, ctx: ExecutionContext, identity: Identity, protocol: Protocol,
  body: Body, turn: Turn, exchange: GatewayExchange | null, coding: string | null, recallId: string,
  persistHuman = true, awaitReceipt = false): Promise<RecallOutcome> {
  let patch = "";
  let memory = turn.kind !== "human" ? "skipped" : "empty";
  let remember = "none";
  let memories: InjectedMemory[] = [];
  if (persistHuman && exchange && turn.kind === "human" && turn.text) {
    try {
      const captured = await persistHumanUtterance(env, exchange);
      if (captured.remember.wrote) remember = captured.remember.indexed ? "indexed" : "saved";
    } catch (error) {
      remember = "failed";
      console.error("gateway human utterance persist failed", { identity: identity.slug, error });
    }
  }
  if (turn.kind === "human" && turn.text) {
    try {
      const filterCode = identity.codingFilter !== false;
      const prior = recentHumanTexts(body, protocol).slice(0, -1).slice(-3)
        .map(text => filterCode ? recallWords(text) : text).filter(Boolean);
      const recalled = await recallPatch(env, identity, filterCode ? recallWords(turn.text) : turn.text, ctx, prior, {
        excludeMessageIds: exchange ? [exchange.userId] : [],
        recallId, turnId: exchange?.injectionTurnId, awaitReceipt,
        // A quote still present in this request's history is visible; recalling it
        // would spend budget without adding information.
        excludeVisibleIn: inputItems(body, protocol).slice(0, -1).map(item => cleanMessageText(visibleText(item.content))).join("\n")
      });
      patch = recalled.text;
      memories = recalled.memories;
      memory = patch ? "injected" : "empty";
    }
    catch (error) {
      memory = "unavailable";
      console.error("gateway recall unavailable", { identity: identity.slug, error });
    }
    // A coding session is not where an anniversary belongs.
    const note = coding ? "" : await meetingNote(env, identity, exchange?.userId);
    if (note) {
      patch = patch ? `${note}\n${patch}` : note;
      if (memory === "empty") memory = "injected";
    }
  }
  return { memory, patch, remember, memories };
}

async function meetingNote(env: Env, identity: Identity, currentMessageId?: string): Promise<string> {
  if (!identity.metOn) return "";
  try {
    return await meetingDayNote(env.DB, {
      namespace: identityNamespace(identity), metOn: identity.metOn, timeZone: readDreamTimeZone(env), currentMessageId
    });
  } catch (error) {
    console.error("gateway meeting note unavailable", { identity: identity.slug, error });
    return "";
  }
}

/** What the reply said and how it ended, onto the exchange, as the gateway records it. */
export function settleOutput(exchange: GatewayExchange, out: OutputCollector, coding: boolean, ok: boolean,
  interrupted: boolean): void {
  const said = coding ? codingSpeech(out) : out;
  exchange.assistantText = said.text;
  exchange.captureKind = out.hasRecordedTool ? "includes_tool" : "visible";
  if (out.model) exchange.model = out.model;
  exchange.completion = !ok || out.failed ? "failed" :
    said.truncated || exchange.completion === "truncated" ? "truncated" :
    interrupted || !out.complete ? "incomplete" : "complete";
}

export async function handleGateway(request: Request, env: Env, ctx: ExecutionContext,
  protocol: Protocol, slug: string | null = null): Promise<Response> {
  const auth = await authenticate(request, env);
  if (!auth.ok) return gatewayError(protocol, "Unauthorized", 401);
  let body: Body;
  try { body = await request.json(); validateBody(body, protocol); }
  catch (error) { return gatewayError(protocol, error instanceof Error ? error.message : "Invalid JSON", 400); }
  let config: GatewayConfig;
  try { config = await loadConfig(env); }
  catch { return gatewayError(protocol, "Gateway configuration unavailable. Apply migrations and check /admin.", 503); }
  const identity = findIdentity(config, auth, slug);
  if (!identity) {
    return gatewayError(protocol, slug
      ? `No identity "${slug}" available for this key. Configure /admin, then use https://<host>/<identity>/v1.`
      : "This key has no identity. Configure one at /admin.", 403);
  }
  // Only main models carry memory and feed Dream; every other model passes through quietly.
  const main = isMainModel(identity, body.model);
  if (protocol === "responses" && main && hasServerState(body, protocol)) {
    return gatewayError(protocol, "Request-only memory requires stateless Responses input: send full history without previous_response_id, conversation or item_reference; or use a model outside the main list.", 400);
  }
  const filterCode = main && identity.codingFilter !== false;
  const coding = filterCode ? codingClient(request.headers, body) : null;
  const turn = classifyTurn(body, protocol, { auxiliary: request.headers.get("x-aelios-purpose") === "auxiliary", filterCode });
  let prepared: PreparedRequest;
  try { prepared = prepareGatewayRequest(env, config, identity, protocol, request, body); }
  catch (error) {
    return gatewayError(protocol, error instanceof Error ? error.message : "Invalid upstream request",
      error instanceof RequestContractError || error instanceof UpstreamRouteError ? 400 : 502);
  }
  if (prepared.removed.length) console.log("gateway request normalized", { protocol, removed: prepared.removed });
  const recallId = newId("rcl");
  const exchange = main && !turn.codeOnly ? await prepareExchange(request, body, identity, protocol, turn, auth.profile.source) : null;
  const { memory: memoryStatus, patch, remember: rememberStatus, memories } = main
    ? await rememberAndRecall(env, ctx, identity, protocol, body, turn, exchange, coding, recallId)
    : { memory: "off", patch: "", remember: "none", memories: [] };
  if (protocol === "responses" && main) prepared.body.store = false;
  try {
    const upstream = await callGatewayUpstream(env, protocol, request, prepared, prepared.body, ctx, patch);
    if (upstream.ok && exchange?.injectionTurnId && memories.length) {
      ctx.waitUntil(recordMemoryInjection(env, exchange.injectionTurnId, memories)
        .catch(() => console.error("gateway recall accounting failed")));
    }
    const headers = new Headers(upstream.headers);
    headers.set("x-aelios-identity", identity.slug);
    headers.set("x-aelios-memory", memoryStatus);
    headers.set("x-aelios-normalized", String(prepared.removed.length));
    headers.set("x-aelios-recall-id", recallId);
    headers.set("x-aelios-remember", rememberStatus);
    headers.set("x-aelios-provider", upstream.headers.get("cf-aig-provider") || "");
    headers.set("x-aelios-model", upstream.headers.get("cf-aig-model") || body.model);
    if (coding) headers.set("x-aelios-coding", coding);
    headers.set("cache-control", "no-store");
    const response = new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
    if (!exchange) return response;
    exchange.httpStatus = upstream.status;
    exchange.model = headers.get("x-aelios-model")!;
    exchange.provider = headers.get("x-aelios-provider")!;
    if (!response.body) {
      exchange.completion = "failed";
      ctx.waitUntil(recordExchange(env, exchange, filterCode).catch(() => console.error("gateway exchange recording failed")));
      return response;
    }
    return observeResponse(response, protocol, ctx, async (out, interrupted) => {
      settleOutput(exchange, out, Boolean(coding), upstream.ok, interrupted);
      await recordExchange(env, exchange, filterCode);
    }, filterCode);
  } catch (error) {
    console.error("gateway upstream error", error);
    if (exchange) {
      exchange.completion = "failed";
      exchange.httpStatus = 502;
      ctx.waitUntil(recordExchange(env, exchange, filterCode).catch(() => console.error("gateway exchange recording failed")));
    }
    return gatewayError(protocol, `Upstream request failed: ${error instanceof Error ? error.message : String(error)}`,
      error instanceof UpstreamRouteError || error instanceof RequestContractError ? error.status : 502);
  }
}
