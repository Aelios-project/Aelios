// /admin's one-click update for Workers that were not deployed from GitHub. It finds the latest
// release on the upstream Forgejo, checks its signature (src/release/bundle.ts) and installs it on
// this Worker through the Cloudflare API (src/release/install.ts). What lives here is only what
// /admin needs on top: where the Cloudflare account, Worker name and sealed token are kept, a lock so
// two clicks do not race, the last result, and the proof that the Worker named is this Worker.
import { authenticate } from "../../auth/apiKey";
import { object } from "../../gateway/config";
import {
  type Bundle, compareTags, embeddedRelease, fetchBundle, type LatestRelease, latestRelease, ReleaseFailure,
  releasePublicKeys
} from "../../release/bundle";
import { type CloudflareTarget, installBundle, validAccount, validWorker, workerBindings } from "../../release/install";
import type { Env } from "../../types";
import { json } from "../../utils/json";
import { sealSecret, unsealSecret } from "../../utils/sealedSecret";
import { type Upstream, upstreamFrom } from "./updateGithub";

export const RELEASE_CONFIG_PATH = "/api/admin/update/cloudflare";
const LOCK_MS = 5 * 60_000;
const VERSION_CACHE_SECONDS = 180;
const ROW = "default";

type Saved = {
  account_id: string | null; worker: string | null; token_enc: string | null;
  running_since: number | null; attempt_id: string | null;
  last_reason: string | null; last_target: string | null; last_detail: string | null;
};
type ReleaseStatus = {
  mode: "release";
  state: "current" | "available" | "setup" | "unavailable" | "deploying" | "failed";
  currentVersion: string | null;
  latestVersion?: string;
  reason?: string;
  detail?: string;
};

/** Release updates replace the GitHub flow for release builds and for deploys that ask for them. */
export function releaseUpdatesEnabled(env: Env): boolean {
  return Boolean(embeddedRelease()) || env.AELIOS_UPDATE_SOURCE?.trim().toLowerCase() === "release";
}

/** On workers.dev the first label of the host is the Worker's name. */
function workerFromHost(request: Request): string | null {
  const host = new URL(request.url).hostname.toLowerCase();
  const labels = host.split(".");
  return host.endsWith(".workers.dev") && labels.length === 4 && validWorker(labels[0]) ? labels[0] : null;
}

function sealContext(accountId: string, worker: string): string {
  return `aelios.cloudflare-update.v1:${accountId.toLowerCase()}:${worker}`;
}

async function savedRow(env: Env): Promise<Saved | null> {
  return env.DB.prepare("SELECT * FROM admin_release_update WHERE id=?").bind(ROW).first<Saved>();
}

async function target(request: Request, env: Env, key: string, saved: Saved | null): Promise<CloudflareTarget | null> {
  const accountId = saved?.account_id || env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const worker = saved?.worker || env.AELIOS_WORKER_NAME?.trim() || workerFromHost(request);
  if (!validAccount(accountId) || !validWorker(worker)) return null;
  const token = env.AELIOS_UPDATE_CLOUDFLARE_TOKEN?.trim() ||
    (saved?.token_enc ? await unsealSecret(key, sealContext(accountId, worker), saved.token_enc) : null);
  return token ? { accountId: accountId.toLowerCase(), worker, token } : null;
}

/** A newer release than the one running, or any release when this build does not know its own. */
function isNewer(latest: string, current: string | undefined): boolean {
  if (!current) return true;
  if (latest === current) return false;
  return compareTags(latest, current) !== -1;
}

async function lock(env: Env, attempt: string): Promise<boolean> {
  const now = Date.now();
  const claimed = await env.DB.prepare(`INSERT INTO admin_release_update (id, attempt_id, running_since) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET attempt_id=excluded.attempt_id, running_since=excluded.running_since
    WHERE admin_release_update.running_since IS NULL OR admin_release_update.running_since < ?`)
    .bind(ROW, attempt, now, now - LOCK_MS).run();
  return Boolean(claimed.meta.changes);
}

async function finish(env: Env, attempt: string, reason: string | null, targetTag: string | null, detail?: string) {
  await env.DB.prepare(`UPDATE admin_release_update SET running_since=NULL, last_reason=?, last_target=?, last_detail=?,
    last_at=? WHERE id=? AND attempt_id=?`).bind(reason, targetTag, detail ?? null, Date.now(), ROW, attempt).run();
}

/** Installs on this Worker only after its own D1 shows the attempt id that was just written to it. */
function installHere(t: CloudflareTarget, bundle: Bundle, attempt: string): Promise<string | null> {
  return installBundle(t, bundle, {
    // The attempt id was just written through this Worker's own D1 binding. Reading it back through the
    // API proves the account, Worker name and database all belong to the Worker answering this request.
    confirmDatabase: async query => {
      const marker = await query(`SELECT attempt_id FROM admin_release_update WHERE id='${ROW}'`);
      if (marker[0]?.attempt_id !== attempt) throw new ReleaseFailure("worker_mismatch");
    }
  });
}

async function latestTag(request: Request, ctx: ExecutionContext, upstream: Upstream): Promise<string> {
  const cache = typeof caches === "undefined" ? undefined : caches.default;
  const cacheKey = new Request(new URL(`/__aelios/release-update/latest?upstream=${encodeURIComponent(upstream.url)}`, request.url));
  const cached = await cache?.match(cacheKey).catch(() => undefined);
  if (cached) return cached.text();
  const { tag } = await latestRelease(upstream);
  if (cache) {
    ctx.waitUntil(cache.put(cacheKey, new Response(tag, {
      headers: { "cache-control": `public, max-age=${VERSION_CACHE_SECONDS}` }
    })).catch(() => {}));
  }
  return tag;
}

async function status(request: Request, env: Env, ctx: ExecutionContext, key: string, upstream: Upstream): Promise<ReleaseStatus> {
  const current = embeddedRelease();
  const base = { mode: "release" as const, currentVersion: current?.tag ?? null };
  const saved = await savedRow(env);
  if (saved?.running_since && Date.now() - saved.running_since < LOCK_MS) return { ...base, state: "deploying" };
  let latest: string;
  try {
    latest = await latestTag(request, ctx, upstream);
  } catch (error) {
    return { ...base, state: "unavailable", reason: error instanceof ReleaseFailure ? error.message : "release_unavailable" };
  }
  if (!isNewer(latest, current?.tag)) return { ...base, state: "current", latestVersion: latest };
  if (!releasePublicKeys().length) return { ...base, state: "unavailable", latestVersion: latest, reason: "release_key_missing" };
  const withLatest = { ...base, latestVersion: latest };
  if (saved?.last_reason && saved.last_target === latest && saved.last_reason !== "schedules_failed") {
    return { ...withLatest, state: "failed", reason: saved.last_reason, ...(saved.last_detail ? { detail: saved.last_detail } : {}) };
  }
  if (!await target(request, env, key, saved)) return { ...withLatest, state: "setup" };
  return { ...withLatest, state: "available" };
}

async function update(request: Request, env: Env, key: string, upstream: Upstream): Promise<Record<string, unknown>> {
  const current = embeddedRelease();
  const base = { mode: "release", currentVersion: current?.tag ?? null };
  const saved = await savedRow(env);
  const t = await target(request, env, key, saved);
  if (!t) return { ...base, state: "setup" };
  const attempt = crypto.randomUUID();
  if (!await lock(env, attempt)) return { ...base, state: "deploying" };
  let latest: LatestRelease | null = null;
  try {
    latest = await latestRelease(upstream);
    if (!isNewer(latest.tag, current?.tag)) {
      await finish(env, attempt, null, latest.tag);
      return { ...base, state: "current", latestVersion: latest.tag };
    }
    const bundle = await fetchBundle(latest);
    const warning = await installHere(t, bundle, attempt);
    await finish(env, attempt, warning, bundle.tag);
    return { ...base, state: "deploying", reason: warning ?? "awaiting_live_release", latestVersion: bundle.tag };
  } catch (error) {
    const failure = error instanceof ReleaseFailure ? error : new ReleaseFailure("update_unavailable");
    await finish(env, attempt, failure.message, latest?.tag ?? null, failure.detail);
    return { ...base, state: "failed", reason: failure.message, ...(latest ? { latestVersion: latest.tag } : {}),
      ...(failure.detail ? { detail: failure.detail } : {}) };
  }
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await request.json();
    return object(body) ? body : {};
  } catch {
    return {};
  }
}

async function config(request: Request, env: Env, key: string): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const saved = await savedRow(env);
  if (request.method === "GET") {
    return json({
      accountId: saved?.account_id || (validAccount(env.CLOUDFLARE_ACCOUNT_ID?.trim()) ? env.CLOUDFLARE_ACCOUNT_ID?.trim() : ""),
      worker: saved?.worker || env.AELIOS_WORKER_NAME?.trim() || workerFromHost(request) || "",
      hasToken: Boolean(env.AELIOS_UPDATE_CLOUDFLARE_TOKEN?.trim() || saved?.token_enc),
      tokenFromSecret: Boolean(env.AELIOS_UPDATE_CLOUDFLARE_TOKEN?.trim())
    }, { headers });
  }
  if (request.method === "DELETE") {
    await env.DB.prepare("UPDATE admin_release_update SET account_id=NULL, worker=NULL, token_enc=NULL WHERE id=?").bind(ROW).run();
    return json({ saved: false }, { headers });
  }
  if (request.method !== "POST") {
    return json({ error: "Use GET, POST or DELETE" }, { status: 405, headers: { ...headers, allow: "GET, POST, DELETE" } });
  }
  const body = await readBody(request);
  const accountId = typeof body.accountId === "string" ? body.accountId.trim().toLowerCase() : "";
  const worker = typeof body.worker === "string" ? body.worker.trim() : "";
  const given = typeof body.token === "string" ? body.token.trim() : "";
  if (!validAccount(accountId)) return json({ error: "account_invalid" }, { status: 400, headers });
  if (!validWorker(worker)) return json({ error: "worker_invalid" }, { status: 400, headers });
  // Keep the saved token when only the account or Worker name changes.
  const previous = saved?.token_enc && saved.account_id && saved.worker
    ? await unsealSecret(key, sealContext(saved.account_id, saved.worker), saved.token_enc) : null;
  const token = given || env.AELIOS_UPDATE_CLOUDFLARE_TOKEN?.trim() || previous;
  if (!token || /\s/.test(token) || token.length > 200) return json({ error: "token_invalid" }, { status: 400, headers });
  try {
    await workerBindings({ accountId, worker, token });
  } catch (error) {
    const reason = error instanceof ReleaseFailure ? error.message : "cloudflare_unavailable";
    return json({ error: reason }, { status: 400, headers });
  }
  const sealed = given || (!env.AELIOS_UPDATE_CLOUDFLARE_TOKEN?.trim() && previous)
    ? await sealSecret(key, sealContext(accountId, worker), token) : null;
  await env.DB.prepare(`INSERT INTO admin_release_update (id, account_id, worker, token_enc, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET account_id=excluded.account_id, worker=excluded.worker, token_enc=excluded.token_enc,
    updated_at=excluded.updated_at, last_reason=NULL, last_target=NULL, last_detail=NULL`)
    .bind(ROW, accountId, worker, sealed, Date.now()).run();
  return json({ saved: true, accountId, worker }, { headers });
}

export async function handleReleaseUpdate(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const auth = await authenticate(request, env);
  const key = env.CHATBOX_API_KEY;
  if (!key || !auth.ok || auth.keyName !== "CHATBOX_API_KEY") return json({ error: "Main key required" }, { status: 401, headers });
  const path = new URL(request.url).pathname;
  if (path === RELEASE_CONFIG_PATH) return config(request, env, key);
  if (path !== "/api/admin/update") return json({ error: "Not found" }, { status: 404, headers });
  const upstream = upstreamFrom(env.AELIOS_UPSTREAM_URL);
  if (!upstream) return json({ mode: "release", state: "off" }, { headers });
  if (request.method === "GET") return json(await status(request, env, ctx, key, upstream), { headers });
  if (request.method === "POST") return json(await update(request, env, key, upstream), { headers });
  return json({ error: "Use GET or POST" }, { status: 405, headers: { ...headers, allow: "GET, POST" } });
}
