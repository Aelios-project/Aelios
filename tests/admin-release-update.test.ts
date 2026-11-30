import { strict as assert } from "node:assert";
import { createHash, generateKeyPairSync, type KeyObject, sign, timingSafeEqual } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { compareTags, type Installable, parseBundle, ReleaseFailure, verifySignature } from "../src/release/bundle";
import { newerMigrations, versionForm } from "../src/release/install";
import { RELEASE_PUBLIC_KEYS } from "../src/release/publicKey";
import { TOKEN_PAGE } from "../src/api/admin/updateRelease";
import worker from "../src/index";

Object.assign(crypto.subtle, { timingSafeEqual });

const origin = "https://companion.example.workers.dev";
const account = "0123456789abcdef0123456789abcdef";
const databaseId = "11111111-2222-3333-4444-555555555555";
const cf = `https://api.cloudflare.com/client/v4/accounts/${account}`;
const releases = "https://git.dan9.si/api/v1/repos/Aelios-project/Aelios/releases/latest";
const download = "https://git.dan9.si/Aelios-project/Aelios/releases/download/v0.2.0";
const oldCommit = "a".repeat(40);
const newCommit = "b".repeat(40);

const moduleCode = "export default { fetch() { return new Response('v0.2.0'); } };";
const entry = (name: string, code: string, type = "esm") => ({
  name, type, asset: `aelios-${name.replaceAll("/", "_")}`, size: Buffer.byteLength(code),
  sha256: createHash("sha256").update(code).digest("hex")
});
const settings = { observability: { enabled: true, logs: { enabled: true, invocation_logs: true } }, cache_options: { enabled: true } };

function makeBundle(overrides: Record<string, unknown> = {}) {
  return {
    format: "aelios-worker-bundle",
    version: 2,
    tag: "v0.2.0",
    commit: newCommit,
    built_at: "2026-11-28T00:00:00.000Z",
    worker: {
      name: "companion-memory-proxy",
      main_module: "index.js",
      compatibility_date: "2026-04-01",
      compatibility_flags: [],
      crons: ["10 20 * * *"],
      vars: { CHAT_MODEL: "deepseek/deepseek-v4-pro", MEMORY_TOP_K: "50" },
      bindings: [{ type: "d1", name: "DB" }, { type: "vectorize", name: "VECTORIZE" }, { type: "queue", name: "MEMORY_QUEUE" },
        { type: "ai", name: "AI" }],
      settings,
      version_metadata: "CF_VERSION"
    },
    migrations: [
      { name: "0001_first.sql", sql: "CREATE TABLE first_table (id INTEGER);" },
      { name: "0002_second.sql", sql: "CREATE TABLE second_table (id INTEGER);\nCREATE INDEX second_idx ON second_table(id)" }
    ],
    modules: [entry("index.js", moduleCode)],
    ...overrides
  };
}

const releaseKey = generateKeyPairSync("ed25519");
const releasePublic = releaseKey.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");

function setup(t: TestContext, options: { release?: string | null; keys?: boolean } = {}) {
  // Trust only the test key here (or no key at all), and give the real list back afterwards.
  const trusted = RELEASE_PUBLIC_KEYS as string[];
  const original = [...trusted];
  trusted.splice(0, trusted.length, ...(options.keys === false ? [] : [releasePublic]));
  t.after(() => { trusted.splice(0, trusted.length, ...original); });
  const sqlite = new DatabaseSync(":memory:");
  for (const file of ["0034_admin_deployment_update.sql", "0035_admin_deployment_github.sql",
    "0037_admin_deployment_sync.sql", "0038_admin_release_update.sql"]) {
    sqlite.exec(readFileSync(`migrations/${file}`, "utf8"));
  }
  sqlite.exec(`CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE,
    applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);
    INSERT INTO d1_migrations (name) VALUES ('0001_first.sql');`);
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
  const release = options.release === undefined ? "v0.1.0" : options.release;
  if (release) Object.assign(globalThis, { __AELIOS_RELEASE__: { tag: release, commit: oldCommit } });
  t.after(() => { delete (globalThis as Record<string, unknown>).__AELIOS_RELEASE__; });

  const env: any = { DB: db, CHATBOX_API_KEY: "owner-test", DEBUG_API_KEY: "debug-test", CF_VERSION: { id: "version-1", tag: "" } };
  const calls: string[] = [];
  const mock = {
    latest: "v0.2.0",
    bundleText: JSON.stringify(makeBundle()),
    moduleText: moduleCode,
    liveVersion: "version-1",
    accountsStatus: 200,
    signature: "",
    signer: releaseKey.privateKey as KeyObject,
    releaseStatus: 200,
    settingsStatus: 200,
    bindings: [
      { type: "d1", name: "DB", id: databaseId },
      { type: "vectorize", name: "VECTORIZE", index_name: "memo-kb" },
      { type: "queue", name: "MEMORY_QUEUE", queue_name: "companion-memory" },
      { type: "ai", name: "AI" },
      { type: "secret_text", name: "CHATBOX_API_KEY" },
      { type: "plain_text", name: "CHAT_MODEL", text: "custom/model" },
      { type: "plain_text", name: "CLOUDFLARE_ACCOUNT_ID", text: account },
      { type: "version_metadata", name: "CF_VERSION" }
    ] as Record<string, unknown>[],
    marker: null as string | null,
    uploadStatus: 200,
    deployStatus: 200,
    crons: ["0 0 * * *"],
    form: null as FormData | null,
    deployment: null as unknown,
    puts: [] as unknown[]
  };
  const reply = (result: unknown, status = 200) => Response.json(status < 400 ? { success: true, errors: [], result }
    : { success: false, errors: [{ code: 10000, message: "denied" }], result: null }, { status });

  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.replace(cf, "cf")}`);
    if (url === releases) {
      if (mock.releaseStatus !== 200) return new Response("down", { status: mock.releaseStatus });
      return Response.json({ tag_name: mock.latest, assets: [
        { name: "aelios-worker.json", browser_download_url: `${download}/aelios-worker.json` },
        { name: "aelios-worker.json.sig", browser_download_url: `${download}/aelios-worker.json.sig` },
        { name: "aelios-index.js", browser_download_url: `${download}/aelios-index.js` }
      ] });
    }
    if (url === `${download}/aelios-index.js`) return new Response(mock.moduleText);
    if (url === `${download}/aelios-worker.json`) return new Response(mock.bundleText);
    if (url === `${download}/aelios-worker.json.sig`) {
      return new Response(mock.signature || sign(null, Buffer.from(mock.bundleText), mock.signer).toString("base64"));
    }
    if (url === "https://api.cloudflare.com/client/v4/accounts?per_page=50") {
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer cf-token-0123456789abcdefghijklmnopqrstuv");
      return reply([{ id: account }], mock.accountsStatus);
    }
    if (!url.startsWith(cf)) throw new Error(`unexpected fetch ${url}`);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer cf-token-0123456789abcdefghijklmnopqrstuv");
    const path = url.slice(cf.length);
    if (path === "/workers/scripts") return reply([{ id: "other-worker" }, { id: "companion" }]);
    if (path === "/workers/scripts/other-worker/deployments") return reply({ deployments: [{ versions: [{ version_id: "someone", percentage: 100 }] }] });
    if (path === "/workers/scripts/companion-memory-proxy/deployments") return reply(null, 404);
    if (path === "/workers/scripts/companion/deployments" && method === "GET") {
      return reply({ deployments: [{ versions: [{ version_id: mock.liveVersion, percentage: 100 }] }] });
    }
    if (path === "/workers/scripts/companion/settings") return reply({ bindings: mock.bindings }, mock.settingsStatus);
    if (path === `/d1/database/${databaseId}/query`) {
      const sql = String(JSON.parse(String(init?.body)).sql);
      if (sql.startsWith("SELECT attempt_id") && mock.marker !== null) return reply([{ results: [{ attempt_id: mock.marker }] }]);
      if (/^SELECT/i.test(sql)) return reply([{ results: sqlite.prepare(sql).all() }]);
      sqlite.exec(sql);
      return reply([{ results: [] }]);
    }
    if (path === "/workers/scripts/companion/versions?bindings_inherit=strict") {
      mock.form = init?.body as FormData;
      return reply({ id: "version-2", number: 2 }, mock.uploadStatus);
    }
    if (path === "/workers/scripts/companion/deployments") {
      mock.deployment = JSON.parse(String(init?.body));
      return reply({ id: "deployment-2" }, mock.deployStatus);
    }
    if (path === "/workers/scripts/companion/schedules") {
      if (method === "PUT") {
        mock.puts.push(JSON.parse(String(init?.body)));
        return reply({ schedules: [] });
      }
      return reply({ schedules: mock.crons.map(cron => ({ cron })) });
    }
    throw new Error(`unexpected Cloudflare call ${method} ${path}`);
  });

  const send = async (path: string, init: RequestInit = {}, key = "owner-test") => {
    const response = await worker.fetch(new Request(origin + path, {
      ...init, headers: { authorization: `Bearer ${key}`, ...(init.headers ?? {}) }
    }), env, { waitUntil() {} } as any);
    return { status: response.status, body: await response.json() as any };
  };
  const request = (method = "GET", key?: string) => send("/api/admin/update", { method }, key);
  const configure = (body: Record<string, unknown> = { token: "cf-token-0123456789abcdefghijklmnopqrstuv" }) =>
    send("/api/admin/update/cloudflare", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  const tables = () => (sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(row => row.name);
  const migrations = () => (sqlite.prepare("SELECT name FROM d1_migrations ORDER BY id").all() as { name: string }[]).map(row => row.name);
  const cloudflareCalls = () => calls.filter(call => call.includes(" cf/"));
  return { env, mock, calls, sqlite, send, request, configure, tables, migrations, cloudflareCalls };
}

test("a release build asks for Cloudflare details before it can update itself", async t => {
  const { request, send } = setup(t);
  assert.equal((await request("GET", "debug-test")).status, 401);
  const status = (await request()).body;
  assert.deepEqual(status, { mode: "release", state: "setup", currentVersion: "v0.1.0", latestVersion: "v0.2.0" });
  const form = (await send("/api/admin/update/cloudflare")).body;
  assert.deepEqual(form, { worker: "", hasToken: false, tokenFromSecret: false, tokenPage: TOKEN_PAGE });
  const page = new URL(form.tokenPage);
  assert.deepEqual(JSON.parse(page.searchParams.get("permissionGroupKeys") ?? ""), [{ key: "workers_scripts", type: "edit" }, { key: "d1", type: "edit" }]);
  assert.equal((await request("POST")).body.state, "setup");
});

test("deploys without a release fall back to the GitHub flow unless they ask for releases", async t => {
  const { env, request, calls } = setup(t, { release: null });
  assert.equal((await request()).body.state, "off");
  assert.deepEqual(calls, []);
  env.AELIOS_UPDATE_SOURCE = "release";
  assert.deepEqual((await request()).body, { mode: "release", state: "setup", currentVersion: null, latestVersion: "v0.2.0" });
});

test("a pasted token is kept only once it finds this very Worker, and never in the clear", async t => {
  const { env, mock, sqlite, send, configure, request } = setup(t);
  assert.equal((await configure({ token: "short" })).body.error, "token_invalid");
  mock.accountsStatus = 403;
  assert.equal((await configure()).body.error, "cloudflare_permission");
  mock.accountsStatus = 200;
  // No script in the account runs this version: another Worker is never picked.
  mock.liveVersion = "version-elsewhere";
  assert.equal((await configure()).body.error, "worker_not_found");
  mock.liveVersion = "version-1";
  const version = env.CF_VERSION;
  delete env.CF_VERSION;
  assert.equal((await configure()).body.error, "version_unknown");
  env.CF_VERSION = version;
  assert.deepEqual((await configure()).body, { saved: true, worker: "companion" });
  const row = sqlite.prepare("SELECT account_id, worker, token_enc FROM admin_release_update").get() as { account_id: string; worker: string; token_enc: string };
  assert.equal(row.account_id, account);
  assert.equal(row.worker, "companion");
  assert.match(row.token_enc, /^v1\./);
  assert.ok(!row.token_enc.includes("cf-token-0123456789"));
  const form = (await send("/api/admin/update/cloudflare")).body;
  assert.deepEqual(form, { worker: "companion", hasToken: true, tokenFromSecret: false, tokenPage: TOKEN_PAGE });
  assert.ok(!JSON.stringify(form).includes("cf-token-0123456789"));
  assert.equal((await request()).body.state, "available");
});

test("an update uploads the version, migrates, deploys and fixes the crons, in that order", async t => {
  const { mock, request, configure, cloudflareCalls, tables, migrations } = setup(t);
  await configure();
  assert.deepEqual((await request()).body, { mode: "release", state: "available", currentVersion: "v0.1.0", latestVersion: "v0.2.0" });
  const before = cloudflareCalls().length;
  const result = (await request("POST")).body;
  assert.deepEqual(result, { mode: "release", currentVersion: "v0.1.0", state: "deploying",
    reason: "awaiting_live_release", latestVersion: "v0.2.0" });
  const steps = cloudflareCalls().slice(before).map(call => call.replace(`/d1/database/${databaseId}`, "/d1"));
  assert.deepEqual(steps, [
    `GET cf/workers/scripts`,
    `GET cf/workers/scripts/companion/deployments`,
    `GET cf/workers/scripts/companion/settings`,
    `POST cf/d1/query`,
    `POST cf/d1/query`,
    `POST cf/workers/scripts/companion/versions?bindings_inherit=strict`,
    `POST cf/d1/query`,
    `POST cf/workers/scripts/companion/deployments`,
    `GET cf/workers/scripts/companion/schedules`,
    `PUT cf/workers/scripts/companion/schedules`
  ]);
  assert.ok(tables().includes("second_table"));
  assert.deepEqual(migrations(), ["0001_first.sql", "0002_second.sql"]);
  assert.deepEqual(mock.deployment, { strategy: "percentage", versions: [{ version_id: "version-2", percentage: 100 }],
    annotations: { "workers/message": "Aelios v0.2.0" } });
  assert.deepEqual(mock.puts, [[{ cron: "10 20 * * *" }]]);

  const form = mock.form as FormData;
  const metadata = JSON.parse(await (form.get("metadata") as Blob).text());
  assert.equal(metadata.main_module, "index.js");
  assert.equal(metadata.compatibility_date, "2026-04-01");
  assert.deepEqual(metadata.keep_bindings, ["plain_text", "json", "secret_text", "secret_key"]);
  assert.deepEqual(metadata.observability, settings.observability);
  assert.deepEqual(metadata.cache_options, settings.cache_options);
  assert.deepEqual(metadata.bindings, [
    { type: "plain_text", name: "CHAT_MODEL", text: "deepseek/deepseek-v4-pro" },
    { type: "plain_text", name: "MEMORY_TOP_K", text: "50" },
    { type: "version_metadata", name: "CF_VERSION" },
    { type: "inherit", name: "DB" },
    { type: "inherit", name: "VECTORIZE" },
    { type: "inherit", name: "MEMORY_QUEUE" },
    { type: "inherit", name: "AI" }
  ]);
  const module = form.get("index.js") as File;
  assert.equal(module.type, "application/javascript+module");
  assert.match(await module.text(), /v0\.2\.0/);
});

test("a second update with nothing pending skips migrations and leaves matching crons alone", async t => {
  const { mock, sqlite, request, configure, cloudflareCalls } = setup(t);
  sqlite.exec("INSERT INTO d1_migrations (name) VALUES ('0002_second.sql')");
  mock.crons = ["10 20 * * *"];
  await configure();
  const before = cloudflareCalls().length;
  assert.equal((await request("POST")).body.reason, "awaiting_live_release");
  const steps = cloudflareCalls().slice(before);
  assert.equal(steps.filter(call => call.includes("/d1/")).length, 2);
  assert.ok(!steps.some(call => call.startsWith("PUT")));
});

test("a bundle signed with another key stops before Cloudflare is touched", async t => {
  const { mock, request, configure, cloudflareCalls, migrations } = setup(t);
  await configure();
  const before = cloudflareCalls().length;
  mock.signer = generateKeyPairSync("ed25519").privateKey;
  const result = (await request("POST")).body;
  assert.equal(result.state, "failed");
  assert.equal(result.reason, "signature_invalid");
  assert.equal(cloudflareCalls().length, before);
  assert.deepEqual(migrations(), ["0001_first.sql"]);
  assert.equal((await request()).body.reason, "signature_invalid");
});

test("a bundle changed after it was signed is refused", async t => {
  const { mock, request, configure, cloudflareCalls } = setup(t);
  await configure();
  const before = cloudflareCalls().length;
  mock.signature = sign(null, Buffer.from(mock.bundleText), releaseKey.privateKey).toString("base64");
  mock.bundleText = mock.bundleText.replace("v0.2.0", "v0.2.0 ");
  assert.equal((await request("POST")).body.reason, "signature_invalid");
  assert.equal(cloudflareCalls().length, before);
});

test("a module changed after the manifest was signed is refused before Cloudflare is touched", async t => {
  const { mock, request, configure, cloudflareCalls } = setup(t);
  await configure();
  const before = cloudflareCalls().length;
  mock.moduleText = moduleCode.replace("v0.2.0", "evil!!");
  const result = (await request("POST")).body;
  assert.equal(result.reason, "signature_invalid");
  assert.equal(result.detail, "aelios-index.js");
  assert.equal(cloudflareCalls().length, before);
});

test("without a release key nothing is offered or installed", async t => {
  const { request, configure, cloudflareCalls } = setup(t, { keys: false });
  await configure();
  const status = (await request()).body;
  assert.equal(status.state, "unavailable");
  assert.equal(status.reason, "release_key_missing");
  const before = cloudflareCalls().length;
  assert.equal((await request("POST")).body.reason, "release_key_missing");
  assert.equal(cloudflareCalls().length, before);
});

test("an older latest release is not offered as an update", async t => {
  const { mock, request, configure } = setup(t, { release: "v0.3.0" });
  await configure();
  assert.equal((await request()).body.state, "current");
  assert.equal((await request("POST")).body.state, "current");
  assert.equal(mock.form, null);
});

test("signatures and tags", async () => {
  const bytes = new TextEncoder().encode("hello").buffer as ArrayBuffer;
  const signature = sign(null, Buffer.from("hello"), releaseKey.privateKey).toString("base64");
  assert.equal(await verifySignature(bytes, signature, [releasePublic]), true);
  assert.equal(await verifySignature(bytes, signature, []), false);
  assert.equal(await verifySignature(bytes, "not base64!", [releasePublic]), false);
  assert.equal(await verifySignature(bytes, signature, [generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64")]), false);
  assert.equal(compareTags("v0.10.0", "v0.9.9"), 1);
  assert.equal(compareTags("0.2.0", "v0.2.0"), 0);
  assert.equal(compareTags("v1.0.0-rc1", "v1.0.0"), null);
});

test("a release that needs a binding the Worker lacks changes nothing", async t => {
  const { mock, request, configure, cloudflareCalls, migrations } = setup(t);
  await configure();
  mock.bindings = mock.bindings.filter(binding => binding.name !== "VECTORIZE");
  const before = cloudflareCalls().length;
  const result = (await request("POST")).body;
  assert.equal(result.reason, "bindings_missing");
  assert.equal(result.detail, "VECTORIZE (vectorize)");
  assert.deepEqual(cloudflareCalls().slice(before), ["GET cf/workers/scripts", "GET cf/workers/scripts/companion/deployments",
    "GET cf/workers/scripts/companion/settings"]);
  assert.deepEqual(migrations(), ["0001_first.sql"]);
});

test("a rejected upload leaves the database and the live Worker as they were", async t => {
  const { mock, request, configure, cloudflareCalls, migrations, tables } = setup(t);
  await configure();
  mock.uploadStatus = 400;
  const result = (await request("POST")).body;
  assert.equal(result.reason, "upload_failed");
  assert.equal(result.detail, "10000 denied");
  assert.deepEqual(migrations(), ["0001_first.sql"]);
  assert.ok(!tables().includes("second_table"));
  assert.ok(!cloudflareCalls().some(call => call.startsWith("POST") && call.includes("/deployments")));
});

test("a Worker name that points at another database is caught before the upload", async t => {
  const { mock, request, configure, cloudflareCalls } = setup(t);
  await configure();
  mock.marker = "someone-else";
  assert.equal((await request("POST")).body.reason, "worker_mismatch");
  assert.ok(!cloudflareCalls().some(call => call.includes("/versions")));
});

test("a failed deploy after migrating says so, and the next click finishes it", async t => {
  const { mock, request, configure, migrations } = setup(t);
  await configure();
  mock.deployStatus = 500;
  assert.equal((await request("POST")).body.reason, "deploy_failed_migrated");
  assert.deepEqual(migrations(), ["0001_first.sql", "0002_second.sql"]);
  assert.equal((await request()).body.reason, "deploy_failed_migrated");
  mock.deployStatus = 200;
  assert.equal((await request("POST")).body.reason, "awaiting_live_release");
  assert.deepEqual(migrations(), ["0001_first.sql", "0002_second.sql"]);
});

test("a database newer than the release refuses to downgrade", async t => {
  const { sqlite, request, configure, cloudflareCalls } = setup(t);
  sqlite.exec("INSERT INTO d1_migrations (name) VALUES ('0099_future.sql')");
  await configure();
  const result = (await request("POST")).body;
  assert.equal(result.reason, "downgrade");
  assert.equal(result.detail, "0099_future.sql");
  assert.ok(!cloudflareCalls().some(call => call.includes("/versions")));
});

test("migrations removed from the repository long ago do not count as a newer database", async t => {
  const { sqlite, request, configure, migrations } = setup(t);
  sqlite.exec("INSERT INTO d1_migrations (name) VALUES ('0001_tg_bot.sql'), ('0002_feishu_bridge.sql')");
  await configure();
  assert.equal((await request("POST")).body.reason, "awaiting_live_release");
  assert.deepEqual(migrations().filter(name => !/_(tg_bot|feishu_bridge)\.sql$/.test(name)), ["0001_first.sql", "0002_second.sql"]);
});

test("only migrations past the newest one a release knows make the database newer", () => {
  const known = ["0001_first.sql", "0039_receipts.sql"];
  assert.deepEqual(newerMigrations(["0001_first.sql", "0007_tg_bot.sql", "0027_branch.sql"], known), []);
  assert.deepEqual(newerMigrations(["0040_next.sql", "manual.sql", "0039_receipts.sql"], known), ["0040_next.sql", "manual.sql"]);
});

test("the running release is current, and an unreachable upstream hides the button", async t => {
  const { mock, request, configure, calls } = setup(t, { release: "v0.2.0" });
  await configure();
  assert.equal((await request()).body.state, "current");
  assert.equal((await request("POST")).body.state, "current");
  assert.ok(!calls.some(call => call.includes("aelios-worker.json")));
  mock.releaseStatus = 503;
  mock.latest = "v0.3.0";
  // GET may be answered from the version cache in production; tests have no cache.
  assert.equal((await request()).body.state, "unavailable");
});

test("one update runs at a time", async t => {
  const { sqlite, request, configure } = setup(t);
  await configure();
  sqlite.prepare("UPDATE admin_release_update SET running_since=?, attempt_id='other'").run(Date.now());
  assert.equal((await request("POST")).body.state, "deploying");
  assert.equal((await request()).body.state, "deploying");
  sqlite.prepare("UPDATE admin_release_update SET running_since=?").run(Date.now() - 10 * 60_000);
  assert.equal((await request("POST")).body.reason, "awaiting_live_release");
});

test("bundles that would write outside their modules or lack an entry are rejected", () => {
  const check = (bundle: unknown, why: string) => {
    assert.throws(() => parseBundle(JSON.stringify(bundle), "v0.2.0"),
      (error: unknown) => error instanceof ReleaseFailure && error.message === "bundle_invalid" && error.detail === why);
  };
  check(makeBundle({ tag: "v9" }), "tag does not match the release");
  check(makeBundle({ modules: [entry("../index.js", "")] }), "modules");
  check(makeBundle({ modules: [{ ...entry("index.js", ""), asset: "../../etc/passwd" }] }), "modules");
  check(makeBundle({ modules: [{ ...entry("index.js", ""), sha256: "nope" }] }), "modules");
  check(makeBundle({ modules: [entry("other.js", "")] }), "main module");
  check(makeBundle({ migrations: [{ name: "x'); DROP TABLE y; --.sql", sql: "" }] }), "migrations");
  check(makeBundle({ version: 1 }), "bundle version 1");
  check({ ...makeBundle(), worker: { ...makeBundle().worker, settings: { unsafe: true } } }, "settings");
  const parsed = parseBundle(JSON.stringify(makeBundle({ modules: [entry("index.js", "export default {}"),
    entry("lib/q.wasm", "\0asm", "compiled_wasm")] })), "v0.2.0");
  const bundle: Installable = { ...parsed, modules: [
    { name: "index.js", type: "esm", bytes: new TextEncoder().encode("export default {}") },
    { name: "lib/q.wasm", type: "compiled_wasm", bytes: new Uint8Array([0, 97, 115, 109]) }
  ] };
  const form = versionForm(bundle, []);
  assert.equal((form.get("lib/q.wasm") as File).type, "application/wasm");
});

test("release bundles never carry one deployment's account or build vars", async () => {
  const scriptModule = "../scripts/release-bundle.mjs";
  const { bundleVars, requiredBindings, scriptSettings } = await import(scriptModule);
  assert.deepEqual(scriptSettings({ observability: { enabled: true }, cache: { enabled: true }, limits: undefined, placement: {} }),
    { observability: { enabled: true }, cache_options: { enabled: true } });
  assert.deepEqual(bundleVars({ CHAT_MODEL: "x", CLOUDFLARE_ACCOUNT_ID: account, AELIOS_BUILD_COMMIT: oldCommit,
    AELIOS_UPDATE_SOURCE: "release" }), { CHAT_MODEL: "x" });
  assert.deepEqual(requiredBindings({ d1_databases: [{ binding: "DB" }], vectorize: [{ binding: "VECTORIZE" }],
    queues: { producers: [{ binding: "MEMORY_QUEUE" }] }, ai: { binding: "AI" } }), [
    { type: "d1", name: "DB" }, { type: "vectorize", name: "VECTORIZE" }, { type: "queue", name: "MEMORY_QUEUE" },
    { type: "ai", name: "AI" }
  ]);
});

test("the release script signs only with a key the committed code trusts", async t => {
  const dir = mkdtempSync(join(tmpdir(), "aelios-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "key.pem");
  writeFileSync(path, releaseKey.privateKey.export({ format: "pem", type: "pkcs8" }));
  const keygen = "../scripts/release-keygen.mjs";
  const { listedKeys, withKey } = await import(keygen);
  const script = "../scripts/release-bundle.mjs";
  const { signingKey, signBundle } = await import(script);
  const empty = 'export const RELEASE_PUBLIC_KEYS: readonly string[] = [\n];\n';
  const trusted = withKey(empty, releasePublic);
  assert.deepEqual(listedKeys(trusted), [releasePublic]);
  assert.deepEqual(listedKeys(withKey(trusted, releasePublic)), [releasePublic]);
  assert.throws(() => signingKey(path, empty), /publicKey\.ts/);
  assert.throws(() => signingKey(join(dir, "missing.pem"), trusted), /release:keygen/);
  const bytes = Buffer.from("bundle");
  const signature = signBundle(bytes, signingKey(path, trusted)).toString("utf8");
  assert.equal(await verifySignature(new Uint8Array(bytes).buffer, signature, [releasePublic]), true);
});
