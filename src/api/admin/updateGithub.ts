import { object } from "../../gateway/config";

/** Where Aelios is published. Deployments can point AELIOS_UPSTREAM_URL somewhere else. */
export const DEFAULT_UPSTREAM_URL = "https://git.dan9.si/Aelios-project/Aelios";
/** The workflow in each deployment repository that pulls the upstream into its main branch. */
export const SYNC_WORKFLOW = "sync-from-dan9.yml";

export class GitHubError extends Error {
  constructor(readonly status: number, readonly rateLimited: boolean) {
    super("GitHub request failed");
  }
}

export async function githubRequest(path: string, token?: string, post?: { body?: object }): Promise<Record<string, unknown>> {
  const response = await fetch(`https://api.github.com${path}`, {
    method: post ? "POST" : "GET",
    headers: {
      "accept": "application/vnd.github+json",
      "user-agent": "Aelios-updater",
      "x-github-api-version": "2022-11-28",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(post?.body ? { "content-type": "application/json" } : {})
    },
    body: post?.body ? JSON.stringify(post.body) : undefined,
    signal: AbortSignal.timeout(8_000),
    redirect: "manual"
  });
  if (!response.ok) {
    throw new GitHubError(response.status, response.status === 429 || response.headers.get("x-ratelimit-remaining") === "0" ||
      response.headers.has("retry-after"));
  }
  // A workflow dispatch answers 204 with no body.
  if (response.status === 204) return {};
  const data: unknown = await response.json();
  if (!object(data)) throw new Error("Invalid response from GitHub");
  return data;
}

export function githubId(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

/** The deployment repository on GitHub: a fork or an independent copy both work. */
export async function deploymentRepository(repo: string, token?: string) {
  let data: Record<string, unknown>;
  try {
    data = await githubRequest(`/repos/${repo}`, token);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return null;
    throw error;
  }
  if (!githubId(data.id) || !object(data.owner) || !githubId(data.owner.id) ||
    !["User", "Organization"].includes(String(data.owner.type))) return null;
  return { id: data.id, ownerId: data.owner.id, organization: data.owner.type === "Organization" };
}

export type Upstream = { url: string; api: string };

/** Accepts only a plain https://host/owner/repo address, with or without .git. */
export function upstreamFrom(value: string | undefined): Upstream | null {
  try {
    const url = new URL(value?.trim() || DEFAULT_UPSTREAM_URL);
    const parts = url.pathname.replace(/\.git$/, "").split("/").filter(Boolean);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || parts.length !== 2 ||
      !parts.every(part => /^[a-z\d_.-]+$/i.test(part))) return null;
    const [owner, repo] = parts;
    return { url: `${url.origin}/${owner}/${repo}`, api: `${url.origin}/api/v1/repos/${owner}/${repo}` };
  } catch {
    return null;
  }
}

export class UpstreamError extends Error {
  constructor() {
    super("Upstream request failed");
  }
}

/** Latest commit on the upstream main branch, read from the Forgejo API. */
export async function upstreamHead(upstream: Upstream): Promise<string> {
  try {
    const response = await fetch(`${upstream.api}/branches/main`, {
      headers: { "accept": "application/json", "user-agent": "Aelios-updater" },
      signal: AbortSignal.timeout(8_000),
      redirect: "manual"
    });
    if (!response.ok) throw new UpstreamError();
    const data: unknown = await response.json();
    const id = object(data) && object(data.commit) ? data.commit.id : null;
    if (typeof id !== "string" || !/^[a-f\d]{40}$/i.test(id)) throw new UpstreamError();
    return id.toLowerCase();
  } catch {
    throw new UpstreamError();
  }
}

export function manualUpdateCommands(upstream: Upstream): string[] {
  return [`git remote add dan9 ${upstream.url}.git`, "git pull --no-rebase dan9 main", "git push"];
}
