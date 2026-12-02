import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import worker from "../src/index";
import type { Env } from "../src/types";

const origin = "https://aelios.test";
const assetPrefix = "/admin/assets/";
const immutable = "public, max-age=31536000, immutable";
const ctx = {} as ExecutionContext;

const pages = [
  { path: "/admin", assets: ["admin.css", "admin-app.js", "alpine.min.js"] },
  { path: "/memory-admin", assets: ["admin.css", "admin-app.js", "alpine.min.js"] },
  { path: "/admin/starmap", assets: ["starmap.css", "starmap.js"] }
];

function localWorker() {
  let dbReads = 0;
  const env: Env = {
    get DB(): D1Database {
      dbReads++;
      throw new Error("Unexpected D1 access");
    }
  };
  return {
    get dbReads() { return dbReads; },
    fetch: (path: string, init?: RequestInit) => worker.fetch(new Request(new URL(path, origin), init), env, ctx)
  };
}

test("admin and starmap use only same-origin static assets with content versions", async () => {
  const app = localWorker();
  const bodies = new Map<string, string>();

  for (const { path, assets } of pages) {
    const response = await app.fetch(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-store");
    const html = await response.text();
    assert.doesNotMatch(html, /cdn\.tailwindcss\.com|unpkg\.com|cdn\.jsdelivr\.net|type\s*=\s*["']importmap["']/i);
    const urls = [...html.matchAll(/<(?:script|link)\b[^>]*\s(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)]
      .map(([, doubleQuoted, singleQuoted, unquoted]) => doubleQuoted ?? singleQuoted ?? unquoted)
      .filter(url => !url.startsWith("data:"));
    assert.deepEqual(urls.map(url => url.split("?")[0]), assets.map(name => assetPrefix + name));

    for (const url of urls) {
      const parsed = new URL(url, origin);
      const name = parsed.pathname.slice(assetPrefix.length);
      const version = parsed.searchParams.get("v");
      assert.match(version ?? "", /^[a-f0-9]{12}$/);
      const asset = await app.fetch(url);
      assert.equal(asset.status, 200);
      assert.equal(asset.headers.get("content-type"), name.endsWith(".css") ? "text/css; charset=utf-8" : "application/javascript; charset=utf-8");
      assert.equal(asset.headers.get("cache-control"), immutable);
      assert.equal(asset.headers.get("x-content-type-options"), "nosniff");
      const etag = `"${version}"`;
      assert.equal(asset.headers.get("etag"), etag);
      const body = await asset.text();
      assert.ok(body.length > 0);
      bodies.set(name, body);

      const unchanged = await app.fetch(url, { headers: { "if-none-match": etag } });
      assert.equal(unchanged.status, 304);
      assert.equal(unchanged.headers.get("etag"), etag);
      assert.equal(unchanged.headers.get("cache-control"), immutable);
      assert.equal(await unchanged.text(), "");
    }
  }

  const css = bodies.get("admin.css") ?? "";
  for (const selector of [".panel{", ".chip{", ".dream-stat{", ".line-clamp-2{", ".line-clamp-5{", ".line-clamp-6{", ".pointer-events-none{", ".opacity-50{", ".sm\\:inline-flex{"]) {
    assert.ok(css.includes(selector), `missing CSS selector ${selector}`);
  }
  assert.match(css, /\.lg\\:grid-cols-\\\[minmax\\\(0(?:\\2c |\\,)1fr\\\)_340px\\\]\{grid-template-columns:minmax\(0,1fr\) 340px\}/);
  assert.ok(css.indexOf(".hidden{") > css.indexOf(".chip{"), "Tailwind display utilities must follow custom component styles");
  const script = bodies.get("admin-app.js");
  assert.ok(script);
  const sandbox = { window: {} };
  assert.equal(runInNewContext(`${script}\ntypeof memoryAdmin`, sandbox), "function");
  assert.equal(runInNewContext("typeof window.AeliosChat.parseChatExport", sandbox), "function");
  assert.equal(app.dbReads, 0);
});

test("asset routes distinguish revalidation, HEAD and missing resources", async () => {
  const app = localWorker();
  const path = `${assetPrefix}admin.css`;
  for (const url of [path, `${path}?v=old`]) {
    const response = await app.fetch(url, { method: "HEAD" });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "public, max-age=300, must-revalidate");
    assert.equal(await response.text(), "");
  }
  assert.equal((await app.fetch(path)).status, 200);
  for (const name of ["does-not-exist.js", "constructor"]) {
    const response = await app.fetch(assetPrefix + name);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  const methodNotAllowed = await app.fetch(path, { method: "POST" });
  assert.equal(methodNotAllowed.status, 405);
  assert.equal(methodNotAllowed.headers.get("allow"), "GET, HEAD");
  assert.equal(app.dbReads, 0);
});

test("the signed release build generates admin assets before bundling the Worker", () => {
  const source = readFileSync(new URL("../scripts/release-bundle.mjs", import.meta.url), "utf8");
  assert.match(source, /function build\(release, outdir\)\s*\{[\s\S]*?spawnSync\("npm", \["run", "build:admin-assets"\][\s\S]*?\["wrangler", "deploy", "--dry-run"/);
});
