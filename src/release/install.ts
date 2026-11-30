// Installing a release bundle on a Worker through the Cloudflare API, in this order:
//   1. check the Worker has the bindings the bundle needs, and which D1 migrations it already has
//   2. upload the code as a new Worker version (not live yet; bindings and secrets are inherited)
//   3. apply the D1 migrations the bundle carries that the database does not have yet
//   4. deploy that version to 100%
//   5. bring the cron triggers in line with the bundle
// Nothing is changed when step 1 or 2 fails. Like bundle.ts this knows nothing about /admin: it needs
// an account, a Worker name and a token, so an installer page can call it with the token a user pastes.
// A first install would add creating the Worker and its D1, Vectorize and Queue before step 1.
import { object } from "../gateway/config";
import { type Installable, type Migration, MODULE_CONTENT_TYPES, ReleaseFailure } from "./bundle";

export const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";
/** Binding types the Worker keeps from its current version without naming them. */
const KEPT_BINDING_TYPES = ["plain_text", "json", "secret_text", "secret_key"];

/** The number a migration file starts with (0039 for 0039_memory_injection_receipts.sql); NaN without one. */
const migrationNumber = (name: string) => Number(/^(\d+)_/.exec(name)?.[1] ?? NaN);

/**
 * Applied migrations this release does not carry that make the database newer than it: numbered past the newest it
 * knows, or not numbered at all. Older numbers are history (files later removed or renamed, a branch tried once)
 * and never make an upgrade a downgrade.
 */
export function newerMigrations(applied: string[], known: string[]): string[] {
  const names = new Set(known);
  const newest = Math.max(0, ...known.map(migrationNumber).filter(Number.isFinite));
  return applied.filter(name => !names.has(name) && !(migrationNumber(name) <= newest));
}

export type CloudflareTarget = { accountId: string; worker: string; token: string };
export type Binding = Record<string, unknown> & { type: string; name: string };
type Rows = Record<string, unknown>[];
export type InstallOptions = {
  /**
   * Runs against the Worker's D1 before anything changes. Throw a ReleaseFailure to stop. The admin
   * update uses it to prove the account and Worker it was given are the Worker doing the update.
   */
  confirmDatabase?: (query: (sql: string) => Promise<Rows>) => Promise<void>;
};

export function validAccount(value: unknown): value is string {
  return typeof value === "string" && /^[a-f\d]{32}$/i.test(value);
}

export function validWorker(value: unknown): value is string {
  return typeof value === "string" && /^[a-z\d][a-z\d_-]{0,62}$/.test(value);
}

class CloudflareError extends Error {
  constructor(readonly status: number, readonly detail: string) {
    super("Cloudflare request failed");
  }
}

async function cloudflare(t: CloudflareTarget, path: string, init: RequestInit = {}): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${CLOUDFLARE_API}/accounts/${t.accountId}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${t.token}`, ...(init.headers ?? {}) },
      redirect: "manual",
      signal: AbortSignal.timeout(60_000)
    });
  } catch {
    throw new CloudflareError(0, "network");
  }
  let data: unknown = null;
  try { data = await response.json(); } catch { /* reported below */ }
  if (!response.ok || !object(data) || data.success !== true) {
    const errors = object(data) && Array.isArray(data.errors) ? data.errors.filter(object) : [];
    const detail = errors.map(error => `${error.code ?? ""} ${typeof error.message === "string" ? error.message : ""}`.trim())
      .join("; ").slice(0, 300);
    throw new CloudflareError(response.status, detail);
  }
  return data.result;
}

function cloudflareFailure(error: unknown, reason: string, notFound?: string): ReleaseFailure {
  if (error instanceof ReleaseFailure) return error;
  if (error instanceof CloudflareError) {
    if ([401, 403].includes(error.status)) return new ReleaseFailure("cloudflare_permission", error.detail || undefined);
    if (notFound && error.status === 404) return new ReleaseFailure(notFound);
    return new ReleaseFailure(reason, error.detail || undefined);
  }
  return new ReleaseFailure(reason);
}

async function d1Query(t: CloudflareTarget, databaseId: string, sql: string): Promise<Rows> {
  const result = await cloudflare(t, `/d1/database/${databaseId}/query`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sql })
  });
  const first = Array.isArray(result) ? result[0] : null;
  return object(first) && Array.isArray(first.results) ? first.results.filter(object) : [];
}

/** The Worker's current bindings. Also how a token is checked before it is saved. */
export async function workerBindings(t: CloudflareTarget): Promise<Binding[]> {
  try {
    const settings = await cloudflare(t, `/workers/scripts/${t.worker}/settings`);
    if (!object(settings) || !Array.isArray(settings.bindings)) throw new ReleaseFailure("upload_failed", "settings");
    return settings.bindings.filter((item: unknown): item is Binding =>
      object(item) && typeof item.type === "string" && typeof item.name === "string");
  } catch (error) {
    throw cloudflareFailure(error, "cloudflare_unavailable", "worker_not_found");
  }
}

function plainBinding(name: string, value: unknown) {
  return typeof value === "string" ? { type: "plain_text", name, text: value } : { type: "json", name, json: value };
}

/**
 * Multipart body for a Worker version: the bundle's code, vars and script settings (observability,
 * cache and the like, which wrangler sends with every upload), its version_metadata binding, and
 * every other binding inherited.
 */
export function versionForm(bundle: Installable, current: Binding[]): FormData {
  const vars = Object.keys(bundle.worker.vars);
  const own = bundle.worker.version_metadata;
  const inherited = current
    .filter(binding => !KEPT_BINDING_TYPES.includes(binding.type) && !vars.includes(binding.name) && binding.name !== own &&
      binding.type !== "version_metadata")
    .map(binding => ({ type: "inherit", name: binding.name }));
  const metadata = {
    ...bundle.worker.settings,
    main_module: bundle.worker.main_module,
    compatibility_date: bundle.worker.compatibility_date,
    compatibility_flags: bundle.worker.compatibility_flags,
    bindings: [...Object.entries(bundle.worker.vars).map(([name, value]) => plainBinding(name, value)),
      ...(own ? [{ type: "version_metadata", name: own }] : []), ...inherited],
    keep_bindings: KEPT_BINDING_TYPES,
    annotations: { "workers/tag": bundle.tag.slice(0, 100), "workers/message": `Aelios ${bundle.tag} (${bundle.commit.slice(0, 12)})` }
  };
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  for (const module of bundle.modules) {
    form.append(module.name, new Blob([module.bytes], { type: MODULE_CONTENT_TYPES[module.type] }), module.name);
  }
  return form;
}

async function accountRequest<T>(token: string, path: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${CLOUDFLARE_API}${path}`, {
      headers: { authorization: `Bearer ${token}` }, redirect: "manual", signal: AbortSignal.timeout(30_000)
    });
  } catch {
    throw new CloudflareError(0, "network");
  }
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok || !object(data) || data.success !== true) throw new CloudflareError(response.status, "");
  return data.result as T;
}

/**
 * The account and Worker whose live deployment is `versionId`, the version running this code. A
 * user pastes only a token; this finds where it applies, and a token that cannot see this very
 * Worker finds nothing rather than another Worker.
 */
export async function findWorker(token: string, versionId: string, preferred: string[]): Promise<{ accountId: string; worker: string } | null> {
  const runs = async (accountId: string, worker: string) => {
    try {
      const result = await accountRequest<unknown>(token, `/accounts/${accountId}/workers/scripts/${worker}/deployments`);
      const latest = object(result) && Array.isArray(result.deployments) ? result.deployments[0] : null;
      return object(latest) && Array.isArray(latest.versions) &&
        latest.versions.some(item => object(item) && item.version_id === versionId);
    } catch (error) {
      if (error instanceof CloudflareError && error.status === 404) return false;
      throw error;
    }
  };
  try {
    const accounts = await accountRequest<unknown>(token, "/accounts?per_page=50");
    for (const account of Array.isArray(accounts) ? accounts.filter(object) : []) {
      if (!validAccount(account.id)) continue;
      const names = preferred.filter(validWorker);
      const listed = await accountRequest<unknown>(token, `/accounts/${account.id}/workers/scripts`).catch(() => []);
      for (const script of Array.isArray(listed) ? listed.filter(object) : []) {
        if (validWorker(script.id) && !names.includes(script.id)) names.push(script.id);
      }
      for (const worker of names.slice(0, 25)) if (await runs(account.id, worker)) return { accountId: account.id.toLowerCase(), worker };
    }
    return null;
  } catch (error) {
    throw cloudflareFailure(error, "cloudflare_unavailable");
  }
}

function sameCrons(a: string[], b: string[]): boolean {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((cron, i) => cron === right[i]);
}

/** Installs `bundle` on the Worker. Returns a warning when the code is live but the crons could not be updated. */
export async function installBundle(t: CloudflareTarget, bundle: Installable, options: InstallOptions = {}): Promise<string | null> {
  const current = await workerBindings(t);
  const missing = bundle.worker.bindings.filter(need => !current.some(have => have.name === need.name && have.type === need.type));
  if (missing.length) throw new ReleaseFailure("bindings_missing", missing.map(item => `${item.name} (${item.type})`).join(", "));
  const database = current.find(binding => binding.type === "d1" &&
    binding.name === bundle.worker.bindings.find(item => item.type === "d1")?.name);
  const databaseId = typeof database?.id === "string" ? database.id : typeof database?.database_id === "string" ? database.database_id : "";
  const hasDatabase = /^[a-f\d-]{32,36}$/i.test(databaseId);
  if (bundle.migrations.length && !hasDatabase) throw new ReleaseFailure("bindings_missing", "DB (d1)");

  let pending: Migration[] = [];
  if (hasDatabase) {
    let applied: string[];
    try {
      await options.confirmDatabase?.(sql => d1Query(t, databaseId, sql));
      applied = bundle.migrations.length
        ? (await d1Query(t, databaseId, "SELECT name FROM d1_migrations ORDER BY id")).map(row => String(row.name))
        : [];
    } catch (error) {
      throw cloudflareFailure(error, "migrations_unknown");
    }
    const unknown = newerMigrations(applied, bundle.migrations.map(item => item.name));
    if (unknown.length) throw new ReleaseFailure("downgrade", unknown.join(", "));
    pending = bundle.migrations.filter(item => !applied.includes(item.name));
  }

  let version: string;
  try {
    const uploaded = await cloudflare(t, `/workers/scripts/${t.worker}/versions?bindings_inherit=strict`, {
      method: "POST", body: versionForm(bundle, current)
    });
    if (!object(uploaded) || typeof uploaded.id !== "string") throw new ReleaseFailure("upload_failed");
    version = uploaded.id;
  } catch (error) {
    throw cloudflareFailure(error, "upload_failed");
  }

  for (const migration of pending) {
    const sql = `${migration.sql.trimEnd().replace(/;?$/, ";")}\nINSERT INTO d1_migrations (name) VALUES ('${migration.name}');`;
    try {
      await d1Query(t, databaseId, sql);
    } catch (error) {
      const failure = cloudflareFailure(error, "migration_failed");
      throw new ReleaseFailure(failure.message, [migration.name, failure.detail].filter(Boolean).join(": "));
    }
  }

  try {
    await cloudflare(t, `/workers/scripts/${t.worker}/deployments`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ strategy: "percentage", versions: [{ version_id: version, percentage: 100 }],
        annotations: { "workers/message": `Aelios ${bundle.tag}` } })
    });
  } catch (error) {
    throw cloudflareFailure(error, pending.length ? "deploy_failed_migrated" : "deploy_failed");
  }

  try {
    const schedules = await cloudflare(t, `/workers/scripts/${t.worker}/schedules`);
    const live = object(schedules) && Array.isArray(schedules.schedules)
      ? schedules.schedules.filter(object).map(item => String(item.cron)) : [];
    if (!sameCrons(live, bundle.worker.crons)) {
      await cloudflare(t, `/workers/scripts/${t.worker}/schedules`, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify(bundle.worker.crons.map(cron => ({ cron })))
      });
    }
  } catch {
    return "schedules_failed";
  }
  return null;
}
