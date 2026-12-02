// Builds the Worker bundle that /admin's "no GitHub" update installs, and optionally publishes it
// as a Forgejo release.
//
//   npm run release:bundle -- --tag v0.2.0             # writes dist/release/
//   npm run release:bundle -- --tag v0.2.0 --publish   # also creates the release on Forgejo
//
// --publish needs FORGEJO_TOKEN (a token with write:repository). FORGEJO_URL and FORGEJO_REPO
// default to https://git.dan9.si and Aelios-project/Aelios.
//
// The bundle is signed with the private key from `npm run release:keygen`: --key <path>, else
// AELIOS_RELEASE_KEY, else ~/.config/aelios-release/ed25519-private.pem. Its public key must already be in the
// committed src/release/publicKey.ts, or no Worker would accept the release.
//
// The release gets:
//   aelios-worker.json      the manifest: D1 migrations, the Worker config, and each module's SHA-256
//   aelios-worker.json.sig  its Ed25519 signature, which the Worker checks before installing anything
//   aelios-<module>         each built module as a file of its own, checked against the manifest
import { spawnSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_KEY_PATH, listedKeys, rawPublicKey } from "./release-keygen.mjs";

export const BUNDLE_NAME = "aelios-worker.json";
export const BUNDLE_FORMAT = "aelios-worker-bundle";
export const BUNDLE_VERSION = 2;
export const SIGNATURE_NAME = `${BUNDLE_NAME}.sig`;

const root = resolve(import.meta.dirname, "..");

function git(args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : "";
}

function parseArgs(argv) {
  const options = { tag: "", publish: false, allowDirty: false, out: join(root, "dist", "release"),
    key: process.env.AELIOS_RELEASE_KEY?.trim() || DEFAULT_KEY_PATH };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tag") options.tag = argv[++i] ?? "";
    else if (arg.startsWith("--tag=")) options.tag = arg.slice(6);
    else if (arg === "--publish") options.publish = true;
    else if (arg === "--allow-dirty") options.allowDirty = true;
    else if (arg === "--out") options.out = resolve(argv[++i] ?? "");
    else if (arg === "--key") options.key = resolve(argv[++i] ?? "");
    else throw new Error(`Unknown option ${arg}`);
  }
  return options;
}

const MODULE_TYPES = [
  [/\.(m?js)$/, "esm"],
  [/\.cjs$/, "commonjs"],
  [/\.wasm$/, "compiled_wasm"],
  [/\.(txt|html|sql)$/, "text"],
  [/\.bin$/, "data"]
];

/** Files wrangler wrote to outdir, as bundle modules. Source maps and wrangler's README stay out. */
export function collectModules(dir) {
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.push(path);
    }
  };
  walk(dir);
  return files
    .map(path => relative(dir, path).split(sep).join("/"))
    .filter(name => name !== "README.md" && !name.endsWith(".map"))
    .sort()
    .map(name => {
      const type = MODULE_TYPES.find(([pattern]) => pattern.test(name))?.[1];
      if (!type) throw new Error(`Don't know how to upload ${name}`);
      const bytes = readFileSync(join(dir, name));
      return { name, type, bytes, asset: `aelios-${name.replaceAll("/", "_")}`, sha256: sha256(bytes), size: bytes.length };
    });
}

/** Binding names a Worker needs before this bundle can run on it. Plain vars are sent with the bundle. */
export function requiredBindings(config) {
  const names = [];
  const add = (type, list, key = "binding") => { for (const item of list ?? []) if (item?.[key]) names.push({ type, name: item[key] }); };
  add("d1", config.d1_databases);
  add("vectorize", config.vectorize);
  add("queue", config.queues?.producers);
  add("kv_namespace", config.kv_namespaces);
  add("r2_bucket", config.r2_buckets);
  add("service", config.services);
  add("durable_object_namespace", config.durable_objects?.bindings, "name");
  if (config.ai?.binding) names.push({ type: "ai", name: config.ai.binding });
  if (config.browser?.binding) names.push({ type: "browser", name: config.browser.binding });
  return names;
}

export function migrationFiles(dir) {
  return readdirSync(dir).filter(name => name.endsWith(".sql")).sort()
    .map(name => ({ name, sql: readFileSync(join(dir, name), "utf8") }));
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The signing key, refused unless the committed publicKey.ts lists its public half. */
export function signingKey(path, committedPublicKeys) {
  let key;
  try {
    key = createPrivateKey(readFileSync(path));
  } catch {
    throw new Error(`读不到签名私钥 ${path}。第一次发布先运行 npm run release:keygen，或用 --key 指定私钥文件。`);
  }
  if (key.asymmetricKeyType !== "ed25519") throw new Error(`${path} 不是 Ed25519 私钥`);
  const raw = rawPublicKey(createPublicKey(key));
  if (!listedKeys(committedPublicKeys).includes(raw)) {
    throw new Error("这把私钥的公钥不在已提交的 src/release/publicKey.ts 里，Worker 不会接受用它签的包。先提交公钥再发布。");
  }
  return key;
}

export function signBundle(bytes, key) {
  return Buffer.from(`${sign(null, bytes, key).toString("base64")}\n`);
}

/** Vars that `npm run deploy` writes for one deployment. A bundle must never carry another deploy's values. */
export const DEPLOY_VARS = ["AELIOS_BUILD_COMMIT", "AELIOS_BUILD_REPO", "AELIOS_BUILD_WORKER", "AELIOS_UPDATE_SOURCE",
  "CLOUDFLARE_ACCOUNT_ID"];

/** Script settings wrangler sends with every upload, under the names its upload metadata uses. */
export function scriptSettings(config) {
  const settings = {
    observability: config.observability,
    cache_options: config.cache,
    limits: config.limits,
    placement: config.placement,
    logpush: config.logpush,
    tail_consumers: config.tail_consumers
  };
  return Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined && value !== null &&
    !(typeof value === "object" && !Array.isArray(value) && !Object.keys(value).length)));
}

export function bundleVars(vars) {
  return Object.fromEntries(Object.entries(vars ?? {}).filter(([name]) => !DEPLOY_VARS.includes(name)));
}

/** The committed wrangler.toml: a local `npm run deploy` rewrites the working copy with account details. */
async function readWranglerConfig() {
  const { unstable_readConfig } = await import("wrangler");
  const committed = git(["show", "HEAD:wrangler.toml"]);
  if (!committed) throw new Error("wrangler.toml is not committed");
  const path = join(root, ".wrangler-release.toml");
  writeFileSync(path, `${committed}\n`);
  try {
    return unstable_readConfig({ config: path });
  } finally {
    rmSync(path, { force: true });
  }
}

function build(release, outdir) {
  const assets = spawnSync("npm", ["run", "build:admin-assets"], { cwd: root, encoding: "utf8" });
  if (assets.error) throw assets.error;
  if (assets.status !== 0) throw new Error(`admin assets build failed\n${assets.stdout}\n${assets.stderr}`);
  rmSync(outdir, { recursive: true, force: true });
  const result = spawnSync("npx", ["wrangler", "deploy", "--dry-run", "--outdir", outdir,
    "--define", `__AELIOS_RELEASE__:${JSON.stringify(release)}`], {
    cwd: root, encoding: "utf8", env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" }
  });
  if (result.status !== 0) throw new Error(`wrangler build failed\n${result.stdout}\n${result.stderr}`);
}

async function forgejo(base, path, token, init = {}) {
  const response = await fetch(`${base}/api/v1${path}`, {
    ...init, headers: { authorization: `token ${token}`, accept: "application/json", ...(init.headers ?? {}) }
  });
  if (!response.ok) throw new Error(`Forgejo ${init.method ?? "GET"} ${path}: ${response.status} ${await response.text()}`);
  return response.status === 204 ? null : response.json();
}

async function publish(release, files) {
  const token = process.env.FORGEJO_TOKEN?.trim();
  if (!token) throw new Error("Set FORGEJO_TOKEN to publish");
  const base = (process.env.FORGEJO_URL?.trim() || "https://git.dan9.si").replace(/\/$/, "");
  const repo = process.env.FORGEJO_REPO?.trim() || "Aelios-project/Aelios";
  const created = await forgejo(base, `/repos/${repo}/releases`, token, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ tag_name: release.tag, target_commitish: release.commit, name: release.tag,
      body: `Aelios ${release.tag}（${release.commit.slice(0, 12)}）`, draft: false, prerelease: false })
  });
  for (const [name, bytes] of files) {
    const form = new FormData();
    form.append("attachment", new Blob([bytes]), name);
    await forgejo(base, `/repos/${repo}/releases/${created.id}/assets?name=${encodeURIComponent(name)}`, token,
      { method: "POST", body: form });
  }
  console.log(`Published ${base}/${repo}/releases/tag/${encodeURIComponent(release.tag)}`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!/^v?\d+\.\d+\.\d+([-.][0-9a-z.-]+)?$/i.test(options.tag)) throw new Error("Pass --tag like v0.2.0");
  const commit = git(["rev-parse", "HEAD"]).toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("Run this inside the git checkout");
  if (!options.allowDirty && git(["status", "--porcelain"])) {
    throw new Error("The working tree has changes. Commit them first, or pass --allow-dirty for a local test build");
  }
  const release = { tag: options.tag, commit };
  const key = signingKey(options.key, git(["show", "HEAD:src/release/publicKey.ts"]));
  const config = await readWranglerConfig();
  const outdir = join(root, "dist", "release-build");
  build(release, outdir);
  const modules = collectModules(outdir);
  rmSync(outdir, { recursive: true, force: true });
  const main = modules.find(module => module.name === "index.js") ?? modules.find(module => module.type === "esm");
  if (!main) throw new Error("wrangler produced no entry module");
  const migrationsDir = join(root, config.d1_databases?.[0]?.migrations_dir ?? "migrations");
  const bundle = {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    tag: release.tag,
    commit,
    built_at: new Date().toISOString(),
    worker: {
      name: config.name,
      main_module: main.name,
      compatibility_date: config.compatibility_date,
      compatibility_flags: config.compatibility_flags ?? [],
      crons: config.triggers?.crons ?? [],
      vars: bundleVars(config.vars),
      bindings: requiredBindings(config),
      settings: scriptSettings(config),
      version_metadata: config.version_metadata?.binding ?? null
    },
    migrations: statSync(migrationsDir, { throwIfNoEntry: false }) ? migrationFiles(migrationsDir) : [],
    modules: modules.map(({ bytes: _bytes, ...entry }) => entry)
  };
  const bytes = Buffer.from(JSON.stringify(bundle));
  const digest = sha256(bytes);
  mkdirSync(options.out, { recursive: true });
  const files = [[BUNDLE_NAME, bytes], [SIGNATURE_NAME, signBundle(bytes, key)], ...modules.map(m => [m.asset, m.bytes])];
  for (const [name, content] of files) writeFileSync(join(options.out, name), content);
  const total = modules.reduce((sum, m) => sum + m.size, 0);
  console.log(`${BUNDLE_NAME}: ${release.tag} ${commit.slice(0, 12)}, manifest ${(bytes.length / 1024).toFixed(0)} KB (sha256 ${digest.slice(0, 16)}), ${modules.length} module(s) ${(total / 1024 / 1024).toFixed(2)} MB, signed`);
  console.log(`Written to ${relative(root, options.out) || "."}`);
  if (options.publish) await publish(release, files);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch(error => {
    console.error(error.message);
    process.exit(1);
  });
}
