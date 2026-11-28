import { authenticate } from "../../auth/apiKey";
import { object } from "../../gateway/config";
import type { Env } from "../../types";
import { json } from "../../utils/json";
import { sealSecret, unsealSecret } from "../../utils/sealedSecret";
import {
  deploymentRepository, GitHubError, githubRequest, manualUpdateCommands, SYNC_WORKFLOW, type Upstream, upstreamFrom,
  upstreamHead
} from "./updateGithub";
import { handleGitHubConnect, installedGitHubApp, mintGitHubUpdateToken } from "./updateGithubApp";
import { handleReleaseUpdate, RELEASE_CONFIG_PATH, releaseUpdatesEnabled } from "./updateRelease";

const DEPLOY_BRANCH = "main";
const START_TIMEOUT = 90_000;
const SYNC_TIMEOUT = 10 * 60_000;
const BUILD_TIMEOUT = 25 * 60_000;
const VERSION_CACHE_SECONDS = 180;

type Settings = {
  current: string; repo: string; worker: string; deployment: string; token?: string; deployHook: string | null; upstream: Upstream;
};
type Attempt = {
  attempt_id: string;
  start_commit: string;
  target_commit: string | null;
  started_at: number;
  hook_started_at: number | null;
  failure: string | null;
  github_token_enc: string | null;
  sync_started_at: number | null;
};
type Run = { status: string; conclusion?: string | null; created_at: string; html_url?: string };
type Build = { status: string; conclusion?: string; completed_at?: string | null; details_url?: string };
type UpdateStatus = {
  state: "off" | "current" | "available" | "connect" | "unavailable" | "starting" | "deploying" | "failed";
  current?: string;
  target?: string;
  reason?: string;
  buildUrl?: string;
  runUrl?: string;
  repo?: string;
  manual?: string[];
};

class UpdateFailure extends Error {}

function sha(value: unknown): string | null {
  return typeof value === "string" && /^[a-f\d]{40}$/i.test(value) ? value.toLowerCase() : null;
}

function deployHookUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.origin === "https://api.cloudflare.com" && !url.username && !url.password && !url.search && !url.hash &&
      /^\/client\/v4\/workers\/builds\/deploy_hooks\/[a-z\d_-]{16,128}$/i.test(url.pathname)) return url.href;
  } catch { /* an invalid deployment variable leaves retries unavailable */ }
  return null;
}

function settings(env: Env): Settings | null {
  const current = sha(env.AELIOS_BUILD_COMMIT);
  const repo = env.AELIOS_BUILD_REPO?.trim() || env.AELIOS_UPDATE_REPO?.trim();
  const worker = env.AELIOS_BUILD_WORKER?.trim();
  const token = env.AELIOS_UPDATE_GITHUB_TOKEN?.trim() || undefined;
  const upstream = upstreamFrom(env.AELIOS_UPSTREAM_URL);
  if (!current || !repo || !worker || !upstream || !/^[a-z\d-]+\/[a-z\d_.-]+$/i.test(repo)) return null;
  const deployment = `${repo.toLowerCase()}:${worker}`;
  return { current, repo, worker, deployment, token, deployHook: deployHookUrl(env.AELIOS_UPDATE_DEPLOY_HOOK), upstream };
}

async function github(config: Settings, path: string, body?: object,
  failures: Record<number, string> = {}): Promise<Record<string, unknown>> {
  try {
    return await githubRequest(path, config.token, body ? { body } : undefined);
  } catch (error) {
    if (error instanceof GitHubError && !error.rateLimited) {
      if (failures[error.status]) throw new UpdateFailure(failures[error.status]);
      if ([401, 403].includes(error.status)) throw new UpdateFailure("github_permission");
    }
    throw new UpdateFailure("github_unavailable");
  }
}

async function latestUpstream(config: Settings): Promise<string> {
  try {
    return await upstreamHead(config.upstream);
  } catch {
    throw new UpdateFailure("upstream_unavailable");
  }
}

async function branchCommit(config: Settings, repo: string): Promise<string> {
  const data = await github(config, `/repos/${repo}/git/ref/heads/${DEPLOY_BRANCH}`);
  const commit = object(data.object) ? sha(data.object.sha) : null;
  if (!commit) throw new UpdateFailure("github_unavailable");
  return commit;
}

/** Whether the upstream commit is missing from `ref` in the deployment repository. */
async function missingUpstream(config: Settings, ref: string, latest: string): Promise<boolean> {
  if (latest === ref) return false;
  let result: Record<string, unknown>;
  try {
    // GitHub includes file diffs only on the first page. Later pages still provide ahead_by.
    result = await github(config, `/repos/${config.repo}/compare/${ref}...${latest}?per_page=1&page=2`, undefined,
      { 404: "not_synced" });
  } catch (error) {
    // The repository does not have the upstream commit until it syncs.
    if (error instanceof UpdateFailure && error.message === "not_synced") return true;
    throw error;
  }
  if (typeof result.ahead_by !== "number") throw new UpdateFailure("github_unavailable");
  return result.ahead_by > 0;
}

async function isBehind(config: Settings): Promise<boolean> {
  return missingUpstream(config, config.current, await latestUpstream(config));
}

async function available(request: Request, ctx: ExecutionContext, config: Settings): Promise<boolean> {
  const cache = typeof caches === "undefined" ? undefined : caches.default;
  const cacheKey = new Request(new URL(`/__aelios/deployment-update/${config.repo.toLowerCase()}/${config.current}?upstream=${
    encodeURIComponent(config.upstream.url)}`, request.url));
  const cached = await cache?.match(cacheKey).catch(() => undefined);
  if (cached) return await cached.text() === "behind";
  const behind = await isBehind(config);
  if (cache) {
    ctx.waitUntil(cache.put(cacheKey, new Response(behind ? "behind" : "current", {
      headers: { "cache-control": `public, max-age=${VERSION_CACHE_SECONDS}` }
    })).catch(() => {}));
  }
  return behind;
}

async function latestBuild(config: Settings, target: string): Promise<Build | undefined> {
  // Match this Worker's check. The Worker that answers the status request confirms deployment.
  const name = `Workers Builds: ${config.worker}`;
  const params = new URLSearchParams({ check_name: name, filter: "latest", per_page: "20" });
  const data = await github(config, `/repos/${config.repo}/commits/${target}/check-runs?${params}`);
  if (!Array.isArray(data.check_runs)) throw new UpdateFailure("github_unavailable");
  return data.check_runs.find(run => object(run) && run.name === name && run.head_sha === target &&
    object(run.app) && run.app.slug === "cloudflare-workers-and-pages" && typeof run.status === "string");
}

function buildLink(build: Build | undefined): string | undefined {
  try {
    const url = new URL(build?.details_url ?? "");
    return url.origin === "https://dash.cloudflare.com" && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}

function runLink(run: Run | undefined): string | undefined {
  try {
    const url = new URL(run?.html_url ?? "");
    return url.origin === "https://github.com" && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}

// The dispatch API does not return the run. Take the newest dispatched run created after the click.
async function syncRun(config: Settings, since: number): Promise<Run | undefined> {
  const params = new URLSearchParams({ event: "workflow_dispatch", branch: DEPLOY_BRANCH, per_page: "10" });
  const data = await github(config, `/repos/${config.repo}/actions/workflows/${SYNC_WORKFLOW}/runs?${params}`);
  if (!Array.isArray(data.workflow_runs)) throw new UpdateFailure("github_unavailable");
  const runs = data.workflow_runs.filter((run): run is Run => object(run) && typeof run.status === "string" &&
    typeof run.created_at === "string" && Date.parse(run.created_at) >= since - 30_000);
  return runs.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
}

function buildTokenContext(config: Settings, attemptId: string): string {
  return `aelios.github-update-build.v1:${config.deployment}:${attemptId}`;
}

async function attemptStatus(env: Env, config: Settings, key: string, attempt: Attempt | null): Promise<UpdateStatus | null> {
  if (!attempt || attempt.start_commit !== config.current) return null;
  const elapsed = Date.now() - attempt.started_at;
  if (attempt.failure) {
    return { state: "failed", reason: attempt.failure,
      ...(attempt.failure === "workflow_missing" ? { manual: manualUpdateCommands(config.upstream) } : {}) };
  }
  const token = config.token ??
    await unsealSecret(key, buildTokenContext(config, attempt.attempt_id), attempt.github_token_enc) ?? undefined;
  const authenticated = { ...config, token };
  let target = attempt.target_commit;
  if (!target) {
    if (!attempt.sync_started_at) {
      return elapsed < START_TIMEOUT ? { state: "starting" } : { state: "failed", reason: "start_timeout" };
    }
    const run = await syncRun(authenticated, attempt.sync_started_at).catch(() => undefined);
    const runUrl = runLink(run);
    const syncing = Date.now() - attempt.sync_started_at < SYNC_TIMEOUT;
    if (run?.status !== "completed") return syncing ? { state: "starting", runUrl } : { state: "failed", runUrl, reason: "sync_timeout" };
    if (run.conclusion !== "success") return { state: "failed", runUrl, reason: "sync_failed" };
    const head = await branchCommit(authenticated, config.repo).catch(() => null);
    if (!head) return { state: "starting", runUrl };
    if (head === config.current) return { state: "failed", runUrl, reason: "sync_incomplete" };
    // The workflow pushed to main, so Workers Builds starts on its own.
    await env.DB.prepare("UPDATE admin_deployment_update SET target_commit=? WHERE deployment=? AND attempt_id=? AND target_commit IS NULL")
      .bind(head, config.deployment, attempt.attempt_id).run();
    target = head;
  }
  const build = await latestBuild(authenticated, target).catch(() => undefined);
  const buildUrl = buildLink(build);
  // A manual retry can leave the previous failed check visible until the new build reports.
  const fromThisBuild = Date.parse(build?.completed_at ?? "") >= (attempt.hook_started_at ?? attempt.started_at);
  if (fromThisBuild && build?.status === "completed" && build.conclusion && build.conclusion !== "success") {
    return { state: "failed", target, buildUrl, reason: "build_failed" };
  }
  if (elapsed >= BUILD_TIMEOUT) return { state: "failed", target, buildUrl, reason: "build_timeout" };
  return { state: "deploying", target, buildUrl,
    ...(fromThisBuild && build?.status === "completed" && build.conclusion === "success" ? { reason: "awaiting_live_commit" } : {}) };
}

async function triggerBuild(config: Settings): Promise<void> {
  if (!config.deployHook) throw new UpdateFailure("deploy_hook_required");
  const response = await fetch(config.deployHook, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(8_000)
  });
  if (!response.ok) throw new UpdateFailure("deploy_hook_failed");
  const data: unknown = await response.json();
  if (!object(data) || data.success !== true || !object(data.result) || typeof data.result.build_uuid !== "string" ||
    (data.result.branch && data.result.branch !== DEPLOY_BRANCH) ||
    (data.result.worker && data.result.worker !== config.worker)) throw new UpdateFailure("deploy_hook_failed");
}

function connectStatus(config: Settings): UpdateStatus {
  return { state: "connect", repo: config.repo };
}

async function hasSyncWorkflow(config: Settings): Promise<boolean> {
  try {
    await github(config, `/repos/${config.repo}/contents/.github/workflows/${SYNC_WORKFLOW}?ref=${DEPLOY_BRANCH}`, undefined,
      { 404: "workflow_missing" });
    return true;
  } catch (error) {
    if (error instanceof UpdateFailure && error.message === "workflow_missing") return false;
    throw error;
  }
}

async function startUpdate(env: Env, config: Settings, key: string, previous: Attempt | null): Promise<UpdateStatus> {
  const latest = await latestUpstream(config);
  if (!await missingUpstream(config, config.current, latest)) return { state: "current" };
  const repository = await deploymentRepository(config.repo, config.token).catch(() => {
    throw new UpdateFailure("github_unavailable");
  });
  if (!repository) throw new UpdateFailure("repo_required");
  const app = config.token ? null : await installedGitHubApp(env, key, config);
  if (!config.token && (!app || app.repository_id !== repository.id || app.owner_id !== repository.ownerId)) {
    return connectStatus(config);
  }
  const id = crypto.randomUUID();
  const start = Date.now();
  const claimed = await env.DB.prepare(`INSERT INTO admin_deployment_update (deployment, attempt_id, start_commit, started_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(deployment) DO UPDATE SET
    attempt_id=excluded.attempt_id, start_commit=excluded.start_commit, started_at=excluded.started_at,
    target_commit=NULL, hook_started_at=NULL, failure=NULL, github_token_enc=NULL, sync_started_at=NULL WHERE attempt_id=?`)
    .bind(config.deployment, id, config.current, start, previous?.attempt_id ?? null).run();
  if (!claimed.meta.changes) return { state: "starting" };

  try {
    const token = app ? await mintGitHubUpdateToken(env, config, app) : config.token;
    if (!token) throw new UpdateFailure("github_connect_required");
    const authenticated = { ...config, token };
    const sealed = app ? await sealSecret(key, buildTokenContext(config, id), token) : null;
    const head = await branchCommit(authenticated, config.repo);
    if (await missingUpstream(authenticated, head, latest)) {
      if (!await hasSyncWorkflow(authenticated)) throw new UpdateFailure("workflow_missing");
      const syncStartedAt = Date.now();
      await github(authenticated, `/repos/${config.repo}/actions/workflows/${SYNC_WORKFLOW}/dispatches`,
        { ref: DEPLOY_BRANCH }, { 403: "actions_permission", 404: "workflow_missing", 422: "sync_rejected" });
      await env.DB.prepare(`UPDATE admin_deployment_update SET sync_started_at=?, github_token_enc=?
        WHERE deployment=? AND attempt_id=?`).bind(syncStartedAt, sealed, config.deployment, id).run();
      return { state: "starting" };
    }
    // The repository already has the upstream commit but this Worker does not run it yet.
    const target = head;
    if (target === config.current) throw new UpdateFailure("sync_incomplete");
    let hookStartedAt = null;
    const build = await latestBuild(authenticated, target);
    const recentlySuccessful = build?.conclusion === "success" &&
      start - Date.parse(build.completed_at ?? "") < START_TIMEOUT;
    if ((!build || build.status === "completed") && !recentlySuccessful) {
      hookStartedAt = Date.now();
      await triggerBuild(config);
    }
    await env.DB.prepare(`UPDATE admin_deployment_update SET target_commit=?, hook_started_at=?, github_token_enc=?
      WHERE deployment=? AND attempt_id=?`).bind(target, hookStartedAt, sealed, config.deployment, id).run();
    return { state: "deploying", target };
  } catch (error) {
    const reason = error instanceof UpdateFailure ? error.message : "update_unavailable";
    await env.DB.prepare("UPDATE admin_deployment_update SET failure=? WHERE deployment=? AND attempt_id=?")
      .bind(reason, config.deployment, id).run();
    if (reason === "github_connect_required") return connectStatus(config);
    return { state: "failed", reason, ...(reason === "workflow_missing" ? { manual: manualUpdateCommands(config.upstream) } : {}) };
  }
}

export async function handleDeploymentUpdate(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (releaseUpdatesEnabled(env) || new URL(request.url).pathname === RELEASE_CONFIG_PATH) {
    return handleReleaseUpdate(request, env, ctx);
  }
  const config = settings(env);
  if (new URL(request.url).pathname !== "/api/admin/update") return handleGitHubConnect(request, env, config);
  const headers = { "cache-control": "no-store" };
  const auth = await authenticate(request, env);
  const key = env.CHATBOX_API_KEY;
  if (!key || !auth.ok || auth.keyName !== "CHATBOX_API_KEY") return json({ error: "Main key required" }, { status: 401, headers });
  if (request.method !== "GET" && request.method !== "POST") {
    return json({ error: "Use GET or POST" }, { status: 405, headers: { ...headers, allow: "GET, POST" } });
  }
  if (!config) return json({ state: "off" }, { headers });
  const reply = (status: UpdateStatus) => json({ ...status, current: config.current }, { headers });
  try {
    const attempt = await env.DB.prepare("SELECT * FROM admin_deployment_update WHERE deployment=?")
      .bind(config.deployment).first<Attempt>();
    const status = await attemptStatus(env, config, key, attempt);
    if (request.method === "GET") {
      if (status && status.state !== "failed") return reply(status);
      if (!await available(request, ctx, config)) return reply({ state: "current" });
      if (!config.token && !await installedGitHubApp(env, key, config)) {
        return reply(await deploymentRepository(config.repo) ? connectStatus(config) : { state: "off" });
      }
      return reply(status && status.reason !== "github_connect_required" ? status : { state: "available" });
    }
    if (status?.state === "starting" || status?.state === "deploying") return reply(status);
    return reply(await startUpdate(env, config, key, attempt));
  } catch (error) {
    const reason = error instanceof UpdateFailure ? error.message : "update_unavailable";
    return reply(request.method === "POST" ? { state: "failed", reason }
      : { state: "unavailable", ...(reason === "upstream_unavailable" ? { reason } : {}) });
  }
}
