import { strict as assert } from "node:assert";
import { timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { ADMIN_APP_SCRIPT, ADMIN_HTML } from "../src/api/admin/ui";
import { COLLECTION_FILE_MAX, COLLECTION_NOTE_MAX, collectionName } from "../src/db/v2";
import { invalidateSettingsCache } from "../src/gateway/config";
import worker from "../src/index";
import { sqliteFixture } from "./support/sqlite";

// 收藏 collection: files she keeps, in R2 with one row each in D1 (/v1/collection). Synthetic data only.
(crypto.subtle as any).timingSafeEqual = (a: Uint8Array, b: Uint8Array) => timingSafeEqual(a, b);
let sqlite: DatabaseSync;
let env: any;
let bucket: ReturnType<typeof fakeBucket>;
let later: Promise<unknown>[];

const TEXT = new TextEncoder();
async function bytesOf(body: any): Promise<Uint8Array> { return new Uint8Array(await new Response(body).arrayBuffer()); }

function fakeBucket() {
  const files = new Map<string, { bytes: Uint8Array; type: string }>();
  const fail = { put: false, get: false, delete: false };
  return {
    files, fail,
    async put(key: string, body: any, options: any) {
      const bytes = await bytesOf(body);
      if (fail.put) throw new Error("R2 is away");
      files.set(key, { bytes, type: options?.httpMetadata?.contentType });
      return { size: bytes.length };
    },
    async get(key: string, options: any) {
      const file = files.get(key);
      if (!file) return null;
      const size = file.bytes.length;
      if (options?.onlyIf?.get("if-none-match") === '"etag"') return { size, httpEtag: '"etag"' };
      if (options?.onlyIf?.has("if-match") && options.onlyIf.get("if-match") !== '"etag"') return { size, httpEtag: '"etag"' };
      if (fail.get) throw new Error("R2 is away");
      const { offset = 0, length = size } = options?.range ?? {};
      assert.ok(offset < size && offset + length <= size, "only asked for what is there");
      return { size, httpEtag: '"etag"', body: file.bytes.slice(offset, offset + length) };
    },
    async delete(key: string) { if (fail.delete) throw new Error("R2 is away"); files.delete(key); }
  };
}

beforeEach((t) => {
  const fixture = sqliteFixture(t as TestContext);
  sqlite = fixture.sqlite;
  invalidateSettingsCache();
  bucket = fakeBucket();
  later = [];
  env = { DB: fixture.db, COLLECTION: bucket, CHATBOX_API_KEY: "owner-key", DEBUG_API_KEY: "debug-key", GUIDE_DOG_API_KEY: "dog-key", DREAM_TIME_ZONE: "UTC" };
  globalThis.fetch = async (url: any) => { throw new Error(`unexpected upstream call: ${url}`); };
});

async function send(path: string, init: { method?: string; body?: any; key?: string | null; headers?: Record<string, string> } = {}) {
  const raw = init.body instanceof Uint8Array;
  const response = await worker.fetch(new Request(`https://aelios.test${path}`, {
    method: init.method ?? "GET",
    headers: { ...(init.key === null ? {} : { authorization: `Bearer ${init.key ?? "owner-key"}` }),
      ...(raw ? { "content-length": String(init.body.length) } : init.body ? { "content-type": "application/json" } : {}), ...init.headers },
    body: raw ? init.body : init.body ? JSON.stringify(init.body) : undefined
  }), env, { waitUntil(p: Promise<unknown>) { later.push(p); } } as any);
  await Promise.all(later.splice(0));
  return response;
}
const add = async (name: string, content = "bytes", query = "", headers: Record<string, string> = {}) => {
  const response = await send(`/v1/collection?name=${encodeURIComponent(name)}${query}`, { method: "POST", body: TEXT.encode(content), headers });
  return { status: response.status, ...(await response.json() as any) };
};
const list = async (query = "") => (await (await send(`/v1/collection${query}`)).json()) as any;
const rows = () => sqlite.prepare("SELECT * FROM collection_items ORDER BY rowid").all() as any[];

test("a file goes into the bucket under a readable name, and is listed, read back and numbered", async () => {
  const first = await add("船票.png", "png bytes", "&date=2026-12-23&note=hello", { "content-type": "image/png" });
  assert.equal(first.status, 201);
  assert.equal(first.created, true);
  assert.equal(first.data.serial, 1);
  assert.equal(first.data.size, 9);
  assert.equal(first.data.object_key, undefined, "where it is kept is not told");
  const [key] = [...bucket.files.keys()];
  assert.match(key, /^default\/2026\/2026-12-23 船票-[0-9a-f]{8}\.png$/);
  const second = await add("信.md", "# hi", "&date=2026-12-25");
  assert.equal(second.data.serial, 2);
  assert.equal(second.data.type, "text/markdown", "the type comes from the name when the request has none");
  const shown = await list();
  assert.equal(shown.storage, true);
  assert.deepEqual(shown.data.map((item: any) => item.name), ["信.md", "船票.png"], "the latest day first");
  assert.equal(shown.data[1].note, "hello");
  const file = await send(`/v1/collection/${first.data.id}/file`);
  assert.equal(await file.text(), "png bytes");
  assert.equal(file.headers.get("content-type"), "image/png");
  assert.match(file.headers.get("content-disposition")!, /^inline; filename\*=UTF-8''%E8%88%B9/);
});

test("a number left by one removed is not filled in, and each space has its own", async () => {
  const one = await add("a.txt");
  await add("b.txt");
  await send(`/v1/collection/${one.data.id}`, { method: "DELETE" });
  assert.equal((await add("c.txt")).data.serial, 3);
  const other = await send("/v1/collection?name=d.txt&namespace=other", { method: "POST", body: TEXT.encode("x"), key: "debug-key" });
  assert.equal(((await other.json()) as any).data.serial, 1);
  assert.equal((await list()).data.length, 2);
});

test("the same client_key is collected once, can be looked up, and again after it was removed", async () => {
  const first = await add("a.png", "one", "&client_key=home/pic/1");
  const again = await add("a.png", "two", "&client_key=home/pic/1");
  assert.equal(again.status, 200);
  assert.equal(again.created, false);
  assert.equal(again.data.id, first.data.id);
  assert.equal(bucket.files.size, 1);
  assert.equal((await list("?client_key=home/pic/1")).data[0].id, first.data.id);
  assert.deepEqual((await list("?client_key=home/pic/2")).data, []);
  await send(`/v1/collection/${first.data.id}`, { method: "DELETE" });
  assert.deepEqual((await list("?client_key=home/pic/1")).data, []);
  const back = await add("a.png", "three", "&client_key=home/pic/1");
  assert.equal(back.status, 201);
  assert.notEqual(back.data.id, first.data.id);
});

test("removing one takes the file out of the bucket; when that fails it is out of sight at once and cleared later", async () => {
  const gone = await add("a.png");
  await send(`/v1/collection/${gone.data.id}`, { method: "DELETE" });
  assert.equal(bucket.files.size, 0);
  assert.equal(rows().length, 0);
  assert.equal((await send(`/v1/collection/${gone.data.id}`, { method: "DELETE" })).status, 404);

  const stuck = await add("b.png");
  bucket.fail.delete = true;
  assert.equal((await send(`/v1/collection/${stuck.data.id}`, { method: "DELETE" })).status, 200);
  assert.equal((await list()).data.length, 0);
  assert.equal(bucket.files.size, 1);
  bucket.fail.delete = false;
  await add("c.png");
  assert.equal(bucket.files.size, 1, "only c.png is left");
  assert.deepEqual(rows().map((row) => row.name), ["c.png"]);
});

test("a failed upload leaves nothing behind; one cut off half way is cleared a day later", async () => {
  bucket.fail.put = true;
  assert.equal((await add("a.png", "x", "&client_key=k")).status, 502);
  assert.equal((await list()).data.length, 0);
  bucket.fail.put = false;
  assert.equal((await add("a.png", "x", "&client_key=k")).status, 201, "the same key can be tried again");
  const cut = sqlite.prepare(`INSERT INTO collection_items (id, namespace, serial, name, type, item_date, source, object_key, state, created_at)
    VALUES (?, 'default', 9, 'cut.png', 'image/png', '2026-12-01', 'human', ?, 'writing', ?)`);
  cut.run("col_old", "default/old", new Date(Date.now() - 2 * 86_400_000).toISOString());
  cut.run("col_now", "default/now", new Date().toISOString());
  bucket.files.set("default/old", { bytes: TEXT.encode("x"), type: "" });
  bucket.files.set("default/now", { bytes: TEXT.encode("x"), type: "" });
  await add("b.png");
  assert.deepEqual(rows().filter((row) => row.state !== "kept").map((row) => row.id), ["col_now"]);
  assert.equal(bucket.files.has("default/old"), false);
  assert.equal(bucket.files.has("default/now"), true);
});

test("refused: no bucket, no length, too big, a wrong date, a note too long", async () => {
  assert.equal((await send("/v1/collection?name=a", { method: "POST", body: TEXT.encode("x"), headers: { "content-length": "" } })).status, 411);
  assert.equal((await send("/v1/collection?name=a", { method: "POST", body: TEXT.encode("x"), headers: { "content-length": String(COLLECTION_FILE_MAX + 1) } })).status, 413);
  assert.equal((await add("a", "x", "&date=2026-02-30")).status, 400);
  assert.equal(rows().length, 0);
  const kept = await add("a");
  assert.equal((await send(`/v1/collection/${kept.data.id}`, { method: "PATCH", body: { note: "x".repeat(COLLECTION_NOTE_MAX + 1) } })).status, 400);
  env.COLLECTION = undefined;
  assert.equal((await add("a")).status, 503);
  const shown = await list();
  assert.equal(shown.storage, false);
  assert.equal(shown.data.length, 1, "what was collected is still listed");
  assert.equal((await send(`/v1/collection/${kept.data.id}/file`)).status, 503);
});

test("the back can be written on, and the small picture is only a small picture", async () => {
  const { data } = await add("a.png");
  const thumb = `data:image/webp;base64,${Buffer.from("tiny").toString("base64")}`;
  const saved = await (await send(`/v1/collection/${data.id}`, { method: "PATCH", body: { note: "去土卫六", date: "2026-12-23", thumb, width: 1200.4, height: 500 } })).json() as any;
  assert.deepEqual([saved.data.note, saved.data.item_date, saved.data.thumb, saved.data.width, saved.data.height], ["去土卫六", "2026-12-23", thumb, 1200, 500]);
  for (const bad of ["https://evil.test/x.png", "data:image/svg+xml;base64,AAAA", "data:image/png;base64,AA\"onerror", `data:image/png;base64,${"A".repeat(60_000)}`]) {
    assert.equal((await send(`/v1/collection/${data.id}`, { method: "PATCH", body: { thumb: bad } })).status, 400, bad.slice(0, 40));
  }
  assert.equal((await send(`/v1/collection/${data.id}`, { method: "PATCH", body: { note: "" } }).then((r) => r.json() as any)).data.note, "");
});

test("a page can be collected but never opens as a page here", async () => {
  const { data } = await add("game.html", "<script>alert(1)</script>", "", { "content-type": "text/html" });
  const file = await send(`/v1/collection/${data.id}/file`);
  assert.equal(file.headers.get("content-type"), "application/octet-stream");
  assert.match(file.headers.get("content-disposition")!, /^attachment/);
  assert.match(file.headers.get("content-security-policy")!, /^sandbox; default-src 'none'/);
  assert.equal(file.headers.get("x-content-type-options"), "nosniff");
  const svg = await add("a.svg", "<svg/>", "", { "content-type": "image/svg+xml" });
  const drawing = await send(`/v1/collection/${svg.data.id}/file`);
  assert.equal(drawing.headers.get("content-type"), "image/svg+xml", "so an <img> can show it");
  assert.match(drawing.headers.get("content-disposition")!, /^attachment/);
});

test("a ticket opens one file for a while without the key, and pieces of it for a player", async () => {
  const { data } = await add("a.mp4", "0123456789", "", { "content-type": "video/mp4" });
  const { data: ticket } = await (await send(`/v1/collection/${data.id}/ticket`, { method: "POST" })).json() as any;
  assert.match(ticket.url, new RegExp(`^/v1/collection/${data.id}/file\\?ticket=[0-9a-f]{64}$`));
  assert.equal(((await (await send(`/v1/collection/${data.id}/ticket`, { method: "POST" })).json()) as any).data.url, ticket.url, "still good, so the same one");
  const whole = await send(ticket.url, { key: null });
  assert.equal(await whole.text(), "0123456789");
  const piece = await send(ticket.url, { key: null, headers: { range: "bytes=2-5" } });
  assert.equal(piece.status, 206);
  assert.equal(piece.headers.get("content-range"), "bytes 2-5/10");
  assert.equal(await piece.text(), "2345");
  for (const [range, status, content] of [["bytes=-3", 206, "bytes 7-9/10"], ["bytes=7-99", 206, "bytes 7-9/10"], ["bytes=0-1,4-5", 200, null], ["bytes=99-", 416, "bytes */10"], ["bytes=-0", 416, "bytes */10"]] as const) {
    const part = await send(ticket.url, { key: null, headers: { range } });
    assert.deepEqual([part.status, part.headers.get("content-range")], [status, content], range);
  }
  assert.equal((await send(ticket.url, { key: null, headers: { "if-match": '"another"' } })).status, 412);
  // R2 being away is not "there is no such piece": a player gives up for good on a 416.
  bucket.fail.get = true;
  await assert.rejects(send(ticket.url, { key: null, headers: { range: "bytes=2-5" } }), /R2 is away/);
  bucket.fail.get = false;
  assert.equal((await send(ticket.url, { key: null, headers: { "if-none-match": '"etag"' } })).status, 304);
  assert.match((await send(`${ticket.url}&download=1`, { key: null })).headers.get("content-disposition")!, /^attachment/);

  const other = await add("b.mp4", "secret");
  assert.equal((await send(ticket.url.replace(data.id, other.data.id), { key: null })).status, 403);
  assert.equal((await send(`/v1/collection/${data.id}/file?ticket=`, { key: null })).status, 403);
  assert.equal((await send(`/v1/collection/${data.id}/file`, { key: null })).status, 401);
  // Nearly over: another device opening it makes it last longer, and does not cut off the one that is playing.
  sqlite.prepare("UPDATE collection_items SET ticket_until = ? WHERE id = ?").run(Date.now() + 60_000, data.id);
  assert.equal(((await (await send(`/v1/collection/${data.id}/ticket`, { method: "POST" })).json()) as any).data.url, ticket.url);
  assert.ok((sqlite.prepare("SELECT ticket_until AS until FROM collection_items WHERE id = ?").get(data.id) as any).until > Date.now() + 3_600_000);

  sqlite.prepare("UPDATE collection_items SET ticket_until = 1 WHERE id = ?").run(data.id);
  assert.equal((await send(ticket.url, { key: null })).status, 403);
  const fresh = await (await send(`/v1/collection/${data.id}/ticket`, { method: "POST" })).json() as any;
  assert.notEqual(fresh.data.url, ticket.url);
});

test("only keys that may read and write memories get in, each to its own space", async () => {
  const { data } = await add("a.png");
  assert.equal((await send("/v1/collection", { key: null })).status, 401);
  assert.equal((await send("/v1/collection", { key: "dog-key" })).status, 403);
  assert.equal((await send(`/v1/collection/${data.id}?namespace=other`, { key: "debug-key" })).status, 404);
  assert.equal((await send(`/v1/collection/${data.id}?namespace=other`, { key: "debug-key", method: "DELETE" })).status, 404);
  const strict = { "x-aelios-require-namespace": "1" };
  const elsewhere = await send("/v1/collection?name=e.txt&namespace=other", { method: "POST", body: TEXT.encode("x"), key: "dog-key", headers: strict });
  assert.equal(elsewhere.status, 409, "refused before anything is written, not put in the key's own space");
  assert.equal((await list()).data.length, 1);
});

test("names are safe to save under", () => {
  assert.equal(collectionName("../../etc/passwd"), "passwd");
  assert.equal(collectionName('a"b<c>.png'), "abc.png");
  assert.equal(collectionName(undefined), "file");
  assert.equal(collectionName("..."), "file");
  assert.equal(collectionName("a\ud800😀.png"), "a😀.png");
  const long = collectionName(`${"长".repeat(300)}.png`);
  assert.equal(Array.from(long).length, 120);
  assert.ok(long.endsWith(".png"));
});

test("nothing else reads the collection: not recall, not Dream, not the tools a model gets", () => {
  const allowed = new Set(["src/db/v2/collection.ts", "src/db/v2/backup.ts", "src/api/backup.ts", "src/api/admin/ui/scripts/backup.ts"]);
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
  for (const path of walk("src").filter((file) => file.endsWith(".ts") && !file.endsWith("assets.generated.ts"))) {
    if (!allowed.has(path)) assert.doesNotMatch(readFileSync(path, "utf8"), /collection_items/, path);
    if (/src\/(?:memory|gateway|assembler|queue)\/|src\/api\/mcp/.test(path)) assert.doesNotMatch(readFileSync(path, "utf8"), /CollectionItem|env\.COLLECTION/, path);
  }
});

function adminPage(request: (path: string, options?: any) => Promise<any>) {
  const history = { state: null as any, pushState(state: any) { history.state = state; }, back() { history.state = null; } };
  const app = runInNewContext(`${ADMIN_APP_SCRIPT}\nmemoryAdmin()`, {
    history, localStorage: { getItem: () => null, setItem() {} }, location: { origin: "https://aelios.test" },
    document: { documentElement: { dataset: {} } }, window: { setTimeout: (run: () => void) => run(), confirm: () => true }
  });
  app.icons = () => {};
  app.apiKey = "owner";
  app.request = request;
  return { app, history };
}
// Arrays made inside the page's own context are not this one's Array.
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const stamp = (id: string, serial: number, item_date: string) => ({ id: `col_${id.repeat(32)}`, serial, item_date, name: `${id}.png`, type: "image/png", size: 1, note: "", thumb: null });

test("the album: by year, and what was written on a back is saved however it is closed", async () => {
  const calls: any[] = [];
  let fail = false;
  const { app, history } = adminPage(async (path, options = {}) => {
    if (options.method === "PATCH") {
      calls.push(JSON.parse(options.body));
      if (fail) throw new Error("offline");
      return { data: {} };
    }
    if (path.includes("/ticket")) return { data: { url: "/v1/collection/x/file?ticket=1" } };
    return { data: [stamp("a", 3, "2027-01-02"), stamp("b", 2, "2026-12-28"), stamp("c", 1, "2026-12-23")], storage: true, paging: { has_more: false } };
  });
  await app.loadCollection();
  assert.deepEqual(plain(app.collectionYears().map((group: any) => [group.year, group.items.length])), [["2027", 1], ["2026", 2]]);

  await app.openStamp(app.collection.items[1]);
  assert.equal(app.stampView.url, "https://aelios.test/v1/collection/x/file?ticket=1");
  app.closeStamp();
  assert.equal(calls.length, 0, "only looked at: nothing to save");
  assert.equal(history.state, null);

  await app.openStamp(app.collection.items[1]);
  app.flipStamp();
  app.stampView.note = "一起去土卫六";
  app.stampView.date = "2027-02-01";
  app.leaveStamp();
  assert.deepEqual(calls.map((call) => [call.note, call.date]), [["一起去土卫六", "2027-02-01"]]);
  assert.deepEqual(plain(app.collection.items.map((item: any) => item.serial)), [2, 3, 1], "moved to where its day is");

  fail = true;
  const said: string[] = [];
  app.notify = (text: string) => said.push(text);
  await app.openStamp(app.collection.items[2]);
  app.stampView.note = "没存上";
  await app.writeStamp();
  assert.equal(app.collection.items[2].note, "", "back to what is really saved");
  assert.equal(app.stampView.note, "没存上", "what was written is still there to try again");
  assert.match(said[0], /保存失败/);
});

test("what could not be saved is still on the back the next time it is opened", async () => {
  let fail = true;
  const { app } = adminPage(async (path, options = {}) => {
    if (options.method === "PATCH") { if (fail) throw new Error("offline"); return { data: {} }; }
    if (path.includes("/ticket")) return { data: { url: "/v1/collection/x/file?ticket=1" } };
    return { data: [stamp("a", 1, "2026-12-28")], storage: true, paging: { has_more: false } };
  });
  app.notify = () => {};
  await app.loadCollection();
  await app.openStamp(app.collection.items[0]);
  app.stampView.note = "写了好久";
  app.closeStamp();
  await new Promise((done) => setImmediate(done));
  assert.equal(app.stampView, null);
  assert.equal(app.collection.items[0].note, "", "the album shows what is really saved");
  await app.loadCollection();
  await app.openStamp(app.collection.items[0]);
  assert.equal(app.stampView.note, "写了好久");
  fail = false;
  app.closeStamp();
  await new Promise((done) => setImmediate(done));
  assert.equal(app.collection.items[0].note, "写了好久");
  assert.deepEqual(plain(app.stampDrafts), {});
});

test("a save that is still under way when the back is opened and closed again does not take the words with it", async () => {
  let answer: { ok(): void; no(): void } | undefined;
  const { app } = adminPage(async (path, options = {}) => {
    if (options.method === "PATCH") return new Promise((resolve, reject) => { answer = { ok: () => resolve({ data: {} }), no: () => reject(new Error("offline")) }; });
    if (path.includes("/ticket")) return { data: { url: "/v1/collection/x/file?ticket=1" } };
    return { data: [{ ...stamp("a", 1, "2026-12-28"), thumb: "data:image/webp;base64,AA" }], storage: true, paging: { has_more: false } };
  });
  app.notify = () => {};
  await app.loadCollection();
  await app.openStamp(app.collection.items[0]);
  app.stampView.note = "慢网里写的";
  app.closeStamp();
  await app.openStamp(app.collection.items[0]);
  app.closeStamp();
  answer!.no();
  await new Promise((done) => setImmediate(done));
  await app.openStamp(app.collection.items[0]);
  assert.equal(app.stampView.note, "慢网里写的");
  app.closeStamp();
  answer!.ok();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(plain(app.stampDrafts), {});
  assert.equal(app.collection.items[0].note, "慢网里写的");
});

test("an original that cannot be shown leaves the small picture, or the drawn face", async () => {
  const { app } = adminPage(async (path) => path.includes("/ticket")
    ? { data: { url: "/v1/collection/x/file?ticket=1" } }
    : { data: [stamp("a", 2, "2026-12-28"), { ...stamp("b", 1, "2026-12-27"), type: "video/x-matroska" }], storage: true, paging: { has_more: false } });
  await app.loadCollection();
  await app.openStamp(app.collection.items[0]);
  assert.match(app.stampSrc(), /ticket=1$/, "with no small picture, the original itself");
  app.stampView.broken = true;
  assert.equal(app.stampSrc(), "");
  await app.openStamp(app.collection.items[1]);
  assert.equal(app.stampSrc(), "", "not one a browser plays");
});

test("the album page is in the admin, under the memories", () => {
  assert.match(ADMIN_HTML, /@click="go\('collection'\)"/);
  for (const kind of ["doc", "page", "audio", "parcel", "picture", "film"]) assert.ok(ADMIN_HTML.includes(`id="art-${kind}"`), kind);
});
