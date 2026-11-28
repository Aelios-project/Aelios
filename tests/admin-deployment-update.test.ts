import { strict as assert } from "node:assert";
import { generateKeyPairSync, type KeyObject, timingSafeEqual, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { ADMIN_HTML } from "../src/api/admin/ui";
import worker from "../src/index";

Object.assign(crypto.subtle, { timingSafeEqual });

const previous = "a".repeat(40);
const latest = "b".repeat(40);
const origin = "https://aelios.test";
const forkPath = "/repos/owner/aelios";
const hook = "https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/00112233445566778899";
const connectPath = "/api/admin/update/connect";
const appId = 621;
const ownerId = 283;
const repoId = 634;
const installationId = 745;
const perms = { contents: "write", checks: "read", workflows: "write", actions: "write" };

test("Workers Builds records the repository of a commit fetched without origin", async () => {
  const sourceModule = "../scripts/workers-build-source.mjs";
  const { workersBuildSource } = await import(sourceModule);
  const worker = "companion";
  const env = { WORKERS_CI: "1", WORKERS_CI_BRANCH: "refs/heads/main", WORKERS_CI_COMMIT_SHA: previous };
  const source = `${previous}\t\t'${previous}' of https://x-access-token:example@github.com/owner/Aelios\n`;
  const otherRevision = `${latest}\t\tbranch 'main' of https://github.com/elsewhere/Aelios\n`;
  assert.deepEqual(workersBuildSource(env, "", worker, [], otherRevision + source), {
    commit: previous, repo: "owner/Aelios", workerName: worker
  });
  assert.equal(workersBuildSource(env, "git@github.com:configured/Aelios.git", worker, [], source).repo, "configured/Aelios");
  assert.equal(workersBuildSource(env, "", worker, [], otherRevision).repo, "");
  const ambiguous = `${source}${previous}\t\tbranch 'main' of https://github.com/elsewhere/Aelios\n`;
  assert.equal(workersBuildSource(env, "", worker, [], ambiguous).repo, "");
  assert.equal(workersBuildSource({ ...env, WORKERS_CI_BRANCH: "refs/heads/preview" }, "", worker, [previous], source).commit, "");
});

function setup(t: TestContext) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync("migrations/0034_admin_deployment_update.sql", "utf8"));
  sqlite.exec(readFileSync("migrations/0035_admin_deployment_github.sql", "utf8"));
  sqlite.exec(readFileSync("migrations/0037_admin_deployment_sync.sql", "utf8"));
  t.after(() => sqlite.close());
  const db = {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      return {
        bind(...values: SQLInputValue[]) {
          return {
            async first() { return statement.get(...values) ?? null; },
            async run() { return { meta: { changes: Number(statement.run(...values).changes) } }; }
          };
        }
      };
    }
  };
  const env: any = { DB: db, CHATBOX_API_KEY: "owner-test", DEBUG_API_KEY: "debug-test",
    AELIOS_BUILD_COMMIT: previous, AELIOS_BUILD_REPO: "owner/aelios", AELIOS_BUILD_WORKER: "companion",
    AELIOS_UPDATE_GITHUB_TOKEN: "github-test", AELIOS_UPDATE_DEPLOY_HOOK: hook };
  const calls: string[] = [];
  const mock = {
    upstream: latest,
    upstreamStatus: 200,
    upstreamHost: "https://git.dan9.si",
    // Commits the deployment repository has. The upstream head is missing until the workflow pushes it.
    known: new Set([previous]),
    commitsAhead: 1,
    repoHead: previous,
    repoStatus: 200,
    ownerType: "User",
    workflowStatus: 200,
    dispatchStatus: 204,
    beforeDispatch: async () => {},
    run: null as { status: string; conclusion?: string } | null,
    build: null as { status: string; conclusion?: string; completed_at?: string } | null,
    buildsStatus: 200,
    pem: "",
    publicKey: null as KeyObject | null,
    installStatus: 404,
    mintStatus: 201,
    // Installations created before the sync workflow lack Actions and reject a token that asks for it.
    legacyInstall: false,
    minted: 0,
    legacyToken: false
  };
  function validateJwt(authorization: string | null) {
    assert.ok(authorization);
    assert.match(authorization, /^Bearer /);
    const [header, claims, signature] = authorization.slice(7).split(".");
    assert.equal(JSON.parse(Buffer.from(header, "base64url").toString()).alg, "RS256");
    const jwt = JSON.parse(Buffer.from(claims, "base64url").toString());
    assert.equal(jwt.iss, "Iv1.test-app");
    assert.equal(jwt.exp - jwt.iat, 600);
    assert.ok(mock.publicKey);
    assert.ok(verify("sha256", Buffer.from(`${header}.${claims}`), mock.publicKey, Buffer.from(signature, "base64url")));
  }
  const runUrl = "https://github.com/owner/aelios/actions/runs/91";
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    calls.push(`${init?.method ?? "GET"} ${url.origin === "https://api.github.com" ? "" : url.origin}${url.pathname}`);
    assert.equal(init?.redirect, "manual");
    if (input === hook) {
      assert.equal(init?.method, "POST");
      assert.equal(new Headers(init?.headers).has("authorization"), false);
      return Response.json({ success: true, result: { build_uuid: "test-build", branch: "main", worker: "companion" } });
    }
    if (url.origin === mock.upstreamHost) {
      assert.equal(url.pathname, "/api/v1/repos/Aelios-project/Aelios/branches/main");
      assert.equal(new Headers(init?.headers).has("authorization"), false);
      return Response.json({ name: "main", commit: { id: mock.upstream } }, { status: mock.upstreamStatus });
    }
    assert.equal(url.origin, "https://api.github.com");
    const authorization = new Headers(init?.headers).get("authorization");
    if (url.pathname === "/app-manifests/github-manifest-code/conversions") {
      assert.equal(init?.method, "POST");
      assert.equal(authorization, null);
      return Response.json({ id: appId, owner: { id: ownerId }, slug: "aelios-update-test", client_id: "Iv1.test-app",
        pem: mock.pem, client_secret: "unused-client-secret", webhook_secret: "unused-webhook-secret" }, { status: 201 });
    }
    if (url.pathname === `${forkPath}/installation`) {
      validateJwt(authorization);
      return Response.json({ id: installationId, app_id: appId, account: { id: ownerId }, permissions: perms },
        { status: mock.installStatus });
    }
    if (url.pathname === `/app/installations/${installationId}/access_tokens`) {
      validateJwt(authorization);
      assert.equal(init?.method, "POST");
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.repository_ids, [repoId]);
      const { actions, ...legacy } = perms;
      if (body.permissions.actions) {
        assert.deepEqual(body.permissions, perms);
        assert.equal(actions, "write");
        if (mock.legacyInstall) return Response.json({ message: "not granted" }, { status: 422 });
      } else {
        assert.deepEqual(body.permissions, legacy);
      }
      mock.minted += 1;
      mock.legacyToken = !body.permissions.actions;
      return Response.json({ token: `installation-grant-${mock.minted}` }, { status: mock.mintStatus });
    }
    const usesInstallation = url.pathname === `${forkPath}/git/ref/heads/main` || url.pathname.endsWith("/check-runs") ||
      url.pathname.includes("/actions/") || url.pathname.includes("/contents/");
    if (env.AELIOS_UPDATE_GITHUB_TOKEN) assert.equal(authorization, "Bearer github-test");
    else if (usesInstallation) assert.equal(authorization, `Bearer installation-grant-${mock.minted}`);
    else if (!url.pathname.includes("/compare/")) assert.equal(authorization, null);
    if (url.pathname.startsWith(`${forkPath}/compare/`)) {
      const target = url.pathname.split("...")[1];
      if (!mock.known.has(target)) return Response.json({ message: "Not Found" }, { status: 404 });
      return Response.json({ ahead_by: mock.commitsAhead });
    }
    if (url.pathname === forkPath) {
      // An independent copy made by the Deploy button has no parent and still updates.
      return Response.json({ id: repoId, owner: { id: ownerId, type: mock.ownerType }, fork: false }, { status: mock.repoStatus });
    }
    if (url.pathname === `${forkPath}/git/ref/heads/main`) return Response.json({ object: { sha: mock.repoHead } });
    if (url.pathname === `${forkPath}/contents/.github/workflows/sync-from-dan9.yml`) {
      assert.equal(url.searchParams.get("ref"), "main");
      return Response.json({ type: "file" }, { status: mock.workflowStatus });
    }
    if (url.pathname === `${forkPath}/actions/workflows/sync-from-dan9.yml/dispatches`) {
      assert.equal(init?.method, "POST");
      assert.deepEqual(JSON.parse(String(init?.body)), { ref: "main" });
      await mock.beforeDispatch();
      const status = mock.legacyToken && !env.AELIOS_UPDATE_GITHUB_TOKEN ? 403 : mock.dispatchStatus;
      return status === 204 ? new Response(null, { status }) : Response.json({ message: "no" }, { status });
    }
    if (url.pathname === `${forkPath}/actions/workflows/sync-from-dan9.yml/runs`) {
      assert.equal(url.searchParams.get("event"), "workflow_dispatch");
      const old = { status: "completed", conclusion: "failure", created_at: new Date(Date.now() - 3_600_000).toISOString(),
        html_url: "https://github.com/owner/aelios/actions/runs/1" };
      const runs = mock.run ? [{ ...mock.run, created_at: new Date(Date.now()).toISOString(), html_url: runUrl }] : [];
      return Response.json({ workflow_runs: [old, ...runs] });
    }
    if (url.pathname === `${forkPath}/commits/${latest}/check-runs`) {
      const other = { status: "completed", conclusion: "failure", app: { slug: "github-actions" } };
      const builds = mock.build ? [{ ...mock.build, name: "Workers Builds: companion", head_sha: latest,
        app: { slug: "cloudflare-workers-and-pages" }, details_url: "https://dash.cloudflare.com/test/builds" }] : [];
      return Response.json({ check_runs: [other, ...builds] }, { status: mock.buildsStatus });
    }
    throw new Error(`unexpected fetch ${url.pathname}`);
  });
  // What the sync workflow does on GitHub: push the upstream commit to main.
  const workflowPushes = () => {
    mock.known.add(mock.upstream);
    mock.repoHead = mock.upstream;
  };
  const send = (path: string, options?: RequestInit) =>
    worker.fetch(new Request(origin + path, options), env, { waitUntil() {} } as any);
  const request = async (method = "GET", key = "owner-test") => {
    const res = await send("/api/admin/update", {
      method, headers: { authorization: `Bearer ${key}` }
    });
    return { status: res.status, body: await res.json() as any };
  };
  const connect = (key = "owner-test", site = origin) =>
    send(connectPath, { method: "POST", headers: { authorization: `Bearer ${key}`, origin: site } });
  const dispatched = () => calls.filter(call => call.endsWith("/dispatches")).length;
  return { env, mock, calls, sqlite, request, send, connect, workflowPushes, dispatched, runUrl };
}

test("update routes need the main key and a Workers Builds deployment", async t => {
  const { env, calls, request, connect } = setup(t);
  assert.equal((await request("POST", "debug-test")).status, 401);
  assert.equal((await connect("debug-test")).status, 401);
  assert.equal((await connect("owner-test", "https://other.test")).status, 403);
  delete env.AELIOS_BUILD_COMMIT;
  assert.equal((await request()).body.state, "off");
  assert.equal((await connect()).status, 409);
  assert.deepEqual(calls, []);
});

test("a new upstream commit on Forgejo is an available update; a repo that has it is current", async t => {
  const { env, mock, calls, request } = setup(t);
  env.AELIOS_UPDATE_REPO = "other/fallback";
  assert.equal((await request()).body.state, "available");
  assert.ok(calls.includes("GET https://git.dan9.si/api/v1/repos/Aelios-project/Aelios/branches/main"));
  mock.known.add(latest);
  mock.commitsAhead = 0;
  assert.equal((await request()).body.state, "current");
  mock.upstream = previous;
  mock.commitsAhead = 1;
  assert.equal((await request()).body.state, "current");
});

test("the upstream address is a setting with a safe default", async t => {
  const { env, mock, calls, request } = setup(t);
  env.AELIOS_UPSTREAM_URL = "https://forge.example/Aelios-project/Aelios.git";
  mock.upstreamHost = "https://forge.example";
  assert.equal((await request()).body.state, "available");
  assert.ok(calls.includes("GET https://forge.example/api/v1/repos/Aelios-project/Aelios/branches/main"));
  for (const value of ["http://forge.example/a/b", "https://user:pass@forge.example/a/b", "https://forge.example/only"]) {
    env.AELIOS_UPSTREAM_URL = value;
    assert.equal((await request()).body.state, "off");
  }
});

test("a Forgejo outage reports the upstream as unavailable and starts nothing", async t => {
  const { mock, request, dispatched } = setup(t);
  mock.upstreamStatus = 502;
  assert.deepEqual((await request()).body, { state: "unavailable", reason: "upstream_unavailable", current: previous });
  assert.equal((await request("POST")).body.reason, "upstream_unavailable");
  assert.equal(dispatched(), 0);
});

test("one click dispatches the sync workflow, follows its run, and only a running commit confirms the update",
  { timeout: 5_000 }, async t => {
    const { env, mock, calls, request, workflowPushes, dispatched, runUrl } = setup(t);
    let entered!: () => void;
    const inDispatch = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const letDispatchFinish = new Promise<void>(resolve => { release = resolve; });
    mock.beforeDispatch = async () => { entered(); await letDispatchFinish; };
    const first = request("POST");
    await inDispatch;
    try {
      assert.equal((await request("POST")).body.state, "starting");
    } finally {
      release();
    }
    assert.equal((await first).body.state, "starting");
    assert.equal(dispatched(), 1);
    assert.equal(calls.some(call => call.includes("merge-upstream")), false);
    assert.deepEqual((await request()).body, { state: "starting", current: previous });

    mock.run = { status: "in_progress" };
    assert.equal((await request()).body.runUrl, runUrl);
    mock.run = { status: "completed", conclusion: "success" };
    workflowPushes();
    const deploying = (await request()).body;
    assert.equal(deploying.state, "deploying");
    assert.equal(deploying.target, latest);
    assert.equal(calls.some(call => call.includes("/deploy_hooks/")), false);
    mock.build = { status: "completed", conclusion: "success", completed_at: new Date().toISOString() };
    assert.equal((await request()).body.reason, "awaiting_live_commit");
    assert.equal((await request("POST")).body.state, "deploying");
    assert.equal(dispatched(), 1);
    env.AELIOS_BUILD_COMMIT = latest;
    assert.equal((await request()).body.state, "current");
  });

test("a failed or rejected sync run does not deploy", async t => {
  const { mock, request, calls, runUrl } = setup(t);
  assert.equal((await request("POST")).body.state, "starting");
  mock.run = { status: "completed", conclusion: "failure" };
  assert.deepEqual((await request()).body, { state: "failed", reason: "sync_failed", runUrl, current: previous });
  // A retry starts a new attempt. Workflows switched off on the Actions tab reject the dispatch.
  mock.dispatchStatus = 422;
  assert.equal((await request("POST")).body.reason, "sync_rejected");
  assert.equal(calls.some(call => call.includes("/deploy_hooks/")), false);
});

test("a repository without the sync workflow gets the manual update commands", async t => {
  const { mock, request, dispatched } = setup(t);
  mock.workflowStatus = 404;
  const manual = ["git remote add dan9 https://git.dan9.si/Aelios-project/Aelios.git", "git pull --no-rebase dan9 main", "git push"];
  assert.deepEqual((await request("POST")).body, { state: "failed", reason: "workflow_missing", manual, current: previous });
  assert.deepEqual((await request()).body.manual, manual);
  assert.equal(dispatched(), 0);
});

test("a token without Actions or Checks permission says which permission is missing", async t => {
  const { mock, request, calls } = setup(t);
  mock.dispatchStatus = 403;
  assert.equal((await request("POST")).body.reason, "actions_permission");
  mock.known.add(latest);
  mock.repoHead = latest;
  mock.buildsStatus = 403;
  assert.equal((await request("POST")).body.reason, "github_permission");
  assert.equal(calls.some(call => call.includes("/deploy_hooks/")), false);
});

test("an already synced repository reuses a running build and retries a failed build through its Deploy Hook", async t => {
  const { mock, request, calls, dispatched } = setup(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  mock.known.add(latest);
  mock.repoHead = latest;
  mock.build = { status: "in_progress" };
  assert.equal((await request("POST")).body.state, "deploying");
  assert.equal(calls.some(call => call.includes("/deploy_hooks/")), false);
  assert.equal(dispatched(), 0);

  now += 10_000;
  mock.build = { status: "completed", conclusion: "failure", completed_at: new Date(now - 500).toISOString() };
  assert.equal((await request()).body.reason, "build_failed");
  // The retry now sees the previously failed check as historical.
  assert.equal((await request("POST")).body.state, "deploying");
  assert.equal(calls.filter(call => call.includes("/deploy_hooks/")).length, 1);
  assert.equal((await request()).body.state, "deploying");
  assert.equal((await request("POST")).body.state, "deploying");
  assert.equal(calls.filter(call => call.includes("/deploy_hooks/")).length, 1);
});

test("an unconnected repository offers GitHub setup only when behind", async t => {
  const { env, mock, request, calls, connect } = setup(t);
  delete env.AELIOS_UPDATE_GITHUB_TOKEN;
  assert.equal((await request()).body.state, "connect");
  assert.equal((await request("POST")).body.state, "connect");
  assert.equal(calls.some(call => call.endsWith("/dispatches")), false);
  mock.repoStatus = 404;
  assert.equal((await request()).body.state, "off");
  mock.repoStatus = 200;
  mock.upstream = previous;
  assert.equal((await request()).body.state, "current");
  mock.ownerType = "Organization";
  const result = await connect();
  assert.match((await result.json() as any).url, /^https:\/\/github\.com\/organizations\/owner\/settings\/apps\/new\?state=/);
});

test("one browser-bound GitHub registration supports later updates with fresh repository-scoped tokens", async t => {
  const { env, mock, request, send, connect, calls, sqlite, workflowPushes } = setup(t);
  delete env.AELIOS_UPDATE_GITHUB_TOKEN;
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  mock.pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  mock.publicKey = publicKey;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);

  const begin = await connect();
  assert.equal(begin.status, 200);
  const data = await begin.json() as { url: string; manifest: string };
  const manifest = JSON.parse(data.manifest);
  assert.equal(manifest.public, false);
  assert.equal(manifest.hook_attributes.active, false);
  assert.deepEqual(manifest.default_permissions, perms);
  const state = new URL(data.url).searchParams.get("state");
  const setCookie = begin.headers.get("set-cookie");
  assert.match(setCookie ?? "", /Secure; HttpOnly; SameSite=Lax/);
  const cookie = setCookie?.split(";")[0] ?? "";
  const registered = new URL(manifest.redirect_url);
  assert.equal(registered.origin, origin);
  registered.searchParams.set("code", "github-manifest-code");
  registered.searchParams.set("state", state ?? "");
  const register = (cookie: string, path = registered.pathname + registered.search) => send(path, { headers: { cookie } });
  const invalid = new URL(registered);
  invalid.searchParams.set("state", "wrong-state");
  assert.match((await register(cookie, invalid.pathname + invalid.search)).headers.get("location") ?? "", /update-github=error/);
  assert.match((await register("")).headers.get("location") ?? "", /update-github=error/);
  assert.equal(calls.some(call => call.endsWith("/conversions")), false);

  const concurrent = await Promise.all([register(cookie), register(cookie)]);
  const redirects = concurrent.map(res => res.headers.get("location")).sort();
  assert.equal(redirects[0], "/admin?update-github=error");
  assert.match(redirects[1] ?? "", /^https:\/\/github\.com\/apps\/aelios-update-test\/installations\/new\?state=/);
  const installState = new URL(redirects[1] ?? "").searchParams.get("state");
  assert.ok(installState);
  assert.match((await register(cookie)).headers.get("location") ?? "", /update-github=error/);
  assert.equal(calls.filter(call => call.endsWith("/conversions")).length, 1);
  assert.equal((await request()).body.state, "connect");
  const installed = new URL(manifest.setup_url);
  installed.searchParams.set("installation_id", "999999");
  const finish = () => send(installed.pathname + installed.search, { headers: { cookie } });
  assert.match((await finish()).headers.get("location") ?? "", /update-github=error/);
  assert.equal(calls.some(call => call.endsWith("/installation")), false);
  installed.searchParams.set("state", installState);
  assert.match((await finish()).headers.get("location") ?? "", /update-github=install/);
  mock.installStatus = 200;
  assert.match((await finish()).headers.get("location") ?? "", /update-github=connected/);
  assert.match((await finish()).headers.get("location") ?? "", /update-github=error/);
  const connection = sqlite.prepare("SELECT app_enc, installation_id, browser_proof FROM admin_deployment_github").get();
  assert.equal(connection?.installation_id, installationId);
  assert.equal(connection?.browser_proof, null);
  assert.match(String(connection?.app_enc), /^v1\./);
  assert.doesNotMatch(String(connection?.app_enc), /PRIVATE KEY|unused-client-secret/);

  now += 30 * 24 * 60 * 60_000;
  assert.equal((await request()).body.state, "available");
  assert.equal(mock.minted, 0);
  assert.equal((await request("POST")).body.state, "starting");
  assert.equal(mock.minted, 1);
  assert.match(String(sqlite.prepare("SELECT github_token_enc FROM admin_deployment_update").get()?.github_token_enc), /^v1\./);
  // Status checks reuse the sealed token until the run finishes.
  mock.run = { status: "completed", conclusion: "success" };
  workflowPushes();
  assert.equal((await request()).body.target, latest);
  mock.build = { status: "completed", conclusion: "success", completed_at: new Date(now).toISOString() };
  assert.equal((await request()).body.reason, "awaiting_live_commit");
  assert.equal(mock.minted, 1);
  now += 61 * 60_000;
  env.AELIOS_BUILD_COMMIT = latest;
  assert.equal((await request()).body.state, "current");

  // An app registered before the sync workflow lacks Actions: the update says which permission to add.
  mock.upstream = "c".repeat(40);
  mock.run = null;
  mock.legacyInstall = true;
  assert.equal((await request("POST")).body.reason, "actions_permission");
  assert.equal(mock.minted, 2);
  assert.equal(calls.filter(call => call.endsWith("/conversions")).length, 1);

  mock.legacyInstall = false;
  mock.mintStatus = 404;
  mock.installStatus = 404;
  assert.equal((await request("POST")).body.state, "connect");
  assert.equal((await request()).body.state, "connect");
  const retry = await connect();
  assert.match((await retry.json() as { url: string }).url,
    /^https:\/\/github\.com\/apps\/aelios-update-test\/installations\/new\?state=/);
});

test("the header offers an update only when needed and polls until the Worker reports up to date", async () => {
  const script = ADMIN_HTML.match(/<script>\s*(function memoryAdmin\(\)[\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const storage = new Map([["aelios.admin.apiKey", "owner-test"]]);
  const timers = new Map<number, () => Promise<void>>();
  const app = runInNewContext(`${script}\nmemoryAdmin()`, {
    localStorage: { getItem: (key: string) => storage.get(key) ?? null },
    location: { origin: "https://aelios.test" },
    window: { setTimeout(next: () => Promise<void>) { timers.set(1, next); return 1; }, clearTimeout(id: number) { timers.delete(id); } }
  });
  app.notify = () => {};
  const states = [{ state: "current" }, { state: "available" }, { state: "deploying" },
    { state: "deploying", reason: "awaiting_live_commit" }, { state: "current" }];
  const methods: string[] = [];
  app.request = async (path: string, init: RequestInit) => {
    assert.equal(path, "/api/admin/update");
    methods.push(init.method ?? "GET");
    return states.shift();
  };
  assert.equal(app.deploymentUpdateVisible(), false);
  await app.loadDeploymentUpdate();
  assert.equal(app.deploymentUpdateVisible(), false);
  assert.equal(timers.size, 0);
  await app.loadDeploymentUpdate();
  assert.equal(app.deploymentUpdateVisible(), true);
  await app.startDeploymentUpdate();
  assert.equal(app.deploymentUpdateBusy(), true);
  assert.equal(app.deploymentUpdateLabel(), "更新中");
  const nextPoll = timers.get(1);
  assert.ok(nextPoll);
  await nextPoll();
  assert.equal(app.deploymentUpdateLabel(), "发布中");
  const finalPoll = timers.get(1);
  assert.ok(finalPoll);
  await finalPoll();
  assert.equal(app.deploymentUpdateVisible(), false);
  assert.equal(timers.size, 0);
  assert.deepEqual(methods, ["GET", "GET", "POST", "GET", "GET"]);
});

test("the header sends the manifest to GitHub and clears the callback marker on return", async () => {
  const script = ADMIN_HTML.match(/<script>\s*(function memoryAdmin\(\)[\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const notices: string[] = [];
  const navigations: string[] = [];
  const field = { name: "", type: "", value: "" };
  const form = {
    action: "", method: "", rel: "", hidden: false,
    append(input: typeof field) { assert.equal(input, field); },
    submit() { navigations.push(this.action); }
  };
  const app = runInNewContext(`${script}\nmemoryAdmin()`, {
    localStorage: { getItem: (key: string) => key === "aelios.admin.apiKey" ? "owner-test" : null },
    URL,
    location: { origin, search: "?update-github=connected", href: `${origin}/admin?update-github=connected` },
    history: { replaceState(_state: null, _title: string, url: string) { navigations.push(url); } },
    document: { createElement: (tag: string) => tag === "form" ? form : field,
      body: { append(node: typeof form) { assert.equal(node, form); } } }
  });
  app.notify = (notice: string) => notices.push(notice);
  app.deploymentUpdateHost = origin;
  app.deploymentUpdate = { state: "connect", repo: "owner/aelios" };
  app.request = async (path: string, init: RequestInit) => {
    assert.equal(path, connectPath);
    assert.equal(init.method, "POST");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer owner-test");
    return { url: "https://github.com/settings/apps/new?state=test-state", manifest: '{"public":false}' };
  };
  assert.equal(app.deploymentUpdateVisible(), true);
  assert.equal(app.deploymentUpdateLabel(), "连接 GitHub");
  await app.startDeploymentUpdate();
  assert.equal(form.method, "POST");
  assert.equal(field.name, "manifest");
  assert.equal(field.value, '{"public":false}');
  app.deploymentGitHubResult();
  assert.deepEqual(navigations, ["https://github.com/settings/apps/new?state=test-state", `${origin}/admin`]);
  assert.deepEqual(notices, ["GitHub 已连接，可以更新了。"]);
});
