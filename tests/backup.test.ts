import { strict as assert } from "node:assert";
import { timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { ADMIN_APP_SCRIPT } from "../src/api/admin/ui";
import { searchChatArchive } from "../src/db/chatArchive";
import { BACKUP_TABLES, LEFT_OUT, searchJournalEntries } from "../src/db/v2";
import { invalidateSettingsCache } from "../src/gateway/config";
import worker from "../src/index";
import { zipCrc, zipOpen, zipWriter } from "../src/memory/transfer/zip";
import { sqliteFixture } from "./support/sqlite";

// 全量备份 (/v1/backup): everything of hers read out of one database and written back into another. Synthetic data only.
(crypto.subtle as any).timingSafeEqual = (a: Uint8Array, b: Uint8Array) => timingSafeEqual(a, b);
type Row = Record<string, any>;
type Home = { sqlite: DatabaseSync; env: any; files: Map<string, Uint8Array>; vectors: Map<string, any> };
let old: Home;
let fresh: Home;

function home(t: TestContext): Home {
  const { sqlite, db } = sqliteFixture(t);
  const files = new Map<string, Uint8Array>();
  const vectors = new Map<string, any>();
  return { sqlite, files, vectors, env: {
    DB: db, CHATBOX_API_KEY: "owner-key", IM_API_KEY: "im-key", DREAM_TIME_ZONE: "UTC",
    COLLECTION: { async put(key: string, body: any) { files.set(key, new Uint8Array(await new Response(body).arrayBuffer())); return { size: files.get(key)!.length }; }, async head(key: string) { return files.has(key) ? { size: files.get(key)!.length } : null; } },
    AI: { async run() { return { data: [[0.1, 0.2]] }; } },
    VECTORIZE: {
      async getByIds(ids: string[]) { return ids.flatMap((id) => vectors.get(id) ?? []); },
      async upsert(rows: any[]) { for (const row of rows) { assert.ok(!vectors.has(row.id), "made once"); vectors.set(row.id, row); } }
    }
  } };
}
beforeEach((t) => {
  invalidateSettingsCache();
  old = home(t as TestContext);
  fresh = home(t as TestContext);
  globalThis.fetch = async (url: any) => { throw new Error(`unexpected upstream call: ${url}`); };
});

async function send(at: Home, path: string, init: { method?: string; body?: any; key?: string } = {}) {
  const raw = init.body instanceof Uint8Array;
  const response = await worker.fetch(new Request(`https://aelios.test${path}`, {
    method: init.method ?? "GET",
    headers: { authorization: `Bearer ${init.key ?? "owner-key"}`, ...(raw ? { "content-length": String(init.body.length) } : init.body ? { "content-type": "application/json" } : {}) },
    body: raw ? init.body : init.body ? JSON.stringify(init.body) : undefined
  }), at.env, { waitUntil() {} } as any);
  return { status: response.status, body: await response.json() as any };
}
const tables = (at: Home): string[] => (at.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Row[]).map((row) => row.name);
const dump = (at: Home, name: string): Row[] => (at.sqlite.prepare(`SELECT * FROM ${name}`).all() as Row[])
  .filter((row) => row.name !== "backup:last")
  .map((row) => { const { rowid: _row, ticket: _ticket, ticket_until: _until, ...rest } = row; return rest; })
  .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

/** As the page does it: every page of every table, in order. */
async function readAll(at: Home): Promise<Map<string, Row[]>> {
  const all = new Map<string, Row[]>();
  const { data } = (await send(at, "/v1/backup?all=1")).body;
  for (const { name, rows: count } of data.tables) {
    const rows: Row[] = [];
    for (let after: number | null = 0; after !== null;) {
      const page: any = (await send(at, `/v1/backup/rows?table=${name}&after=${after}`)).body.data;
      rows.push(...page.rows);
      after = page.next;
    }
    assert.equal(rows.length, count, name);
    all.set(name, rows);
  }
  return all;
}
const write = (at: Home, table: string, rows: Row[]) => send(at, "/v1/backup/rows", { method: "POST", body: { table, rows } });

/** One row in every table of the backup, made from the table itself: a column added later is in the test by itself. */
function fill(at: Home): void {
  for (const name of Object.keys(BACKUP_TABLES)) {
    const columns = (at.sqlite.prepare(`PRAGMA table_info(${name})`).all() as Row[]).filter((column) => column.name !== "rowid");
    for (const n of [1, 2]) {
      const value = (column: Row) => {
        if (column.name === "namespace") return n === 1 ? "default" : "second";
        if (column.name === "rel_type") return "supports";
        if (column.name === "vector_id") return `${name}_vector_${n}`;
        if (column.name === "entry_date") return `2026-12-2${n}`;
        if (column.name === "state") return "kept";
        if (column.name === "role") return n === 1 ? "user" : "assistant";
        if (column.name === "superseded_by" || column.name === "superseded_by_id") return null;
        if (column.name === "status") return "active";
        if (column.name === "content") return `第 ${n} 条${name}：一起去土卫六 "引号" \n换行`;
        if (/json$|^provenance$|^tags$|ids$|refs$|^aliases$|^examples$|^input/.test(column.name)) return "[]";
        if (/REAL/i.test(column.type)) return 0.25 * n;
        if (/INT/i.test(column.type)) return n;
        return column.notnull || column.pk ? `${name}-${column.name}-${n}` : null;
      };
      at.sqlite.prepare(`INSERT INTO ${name} (${columns.map((column) => column.name).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...columns.map(value));
    }
  }
}

test("every table is either in the backup or left out for a reason", () => {
  const derived = (name: string) => /_fts_(?:data|idx|docsize|config|content)$/.test(name);
  const known = new Set([...Object.keys(BACKUP_TABLES), ...Object.keys(LEFT_OUT)]);
  assert.deepEqual(tables(old).filter((name) => !known.has(name) && !derived(name) && !/^(?:d1_|_cf_)/.test(name)), [],
    "a new table: put it in BACKUP_TABLES, or in LEFT_OUT with why (src/db/v2/backup.ts)");
  assert.deepEqual([...known].filter((name) => !tables(old).includes(name)), []);
  assert.deepEqual(Object.keys(BACKUP_TABLES).filter((name) => name in LEFT_OUT), []);
});

test("what comes out of one database goes into an empty one the same, and twice changes nothing", async () => {
  fill(old);
  const all = await readAll(old);
  for (const again of [false, true]) {
    for (const [name, rows] of all) {
      const { status, body } = await write(fresh, name, rows);
      assert.deepEqual([status, body.data?.written], [200, again ? 0 : rows.length], `${name}: ${JSON.stringify(body)}`);
    }
    for (const name of all.keys()) assert.deepEqual(dump(fresh, name), dump(old, name), name);
  }
  // What is made from them is made again: search, vectors, counts. Restored talk is not new talk to go through.
  assert.equal(((await searchChatArchive(fresh.env.DB, "default", { query: "土卫六" })) as any).hits.length, 1);
  assert.equal((await searchJournalEntries(fresh.env.DB, { namespace: "default", query: "土卫六" })).rows.length, 1);
  assert.equal(fresh.vectors.size, 4, "two memories and two long-tail lines");
  assert.equal((fresh.sqlite.prepare("SELECT COUNT(*) AS n FROM rolling_inbox").get() as Row).n, 0);
  assert.equal((fresh.sqlite.prepare("SELECT SUM(active_count) AS n FROM memory_type_counts").get() as Row).n, 2);
  let indexed = 0;
  for (const namespace of ["default", "second"]) for (let more = 1; more;) indexed += more = (await send(fresh, "/v1/backup/index", { method: "POST", body: { namespace } })).body.data.indexed;
  assert.equal(indexed, 4, "two memories and two messages");
});

test("an answer lost on the way back: sent again, nothing is gone through twice and nothing is left without its index", async () => {
  fill(old);
  const all = await readAll(old);
  // Said here a moment ago and not gone through yet: it is in the backup too, and still waits its turn.
  const [waiting, back] = all.get("messages")!;
  const insert = fresh.sqlite.prepare("INSERT INTO messages (id, conversation_id, namespace, role, content, created_at) VALUES (?, 'c', ?, 'user', 'x', '2026-12-28T00:00:00.000Z')");
  insert.run(waiting.id, waiting.namespace);
  for (const again of [0, 1]) {
    assert.equal((await write(fresh, "messages", [waiting, back])).body.data.written, again ? 0 : 1);
    assert.deepEqual((fresh.sqlite.prepare("SELECT message_id FROM rolling_inbox").all() as Row[]).map((row) => row.message_id), [waiting.id]);
  }
  // The model was away: written, said to be without its vector, and made up for the next time.
  const run = fresh.env.AI.run;
  fresh.env.AI.run = async () => { throw new Error("over today's limit"); };
  const longtail = await write(fresh, "longtail", all.get("longtail")!);
  assert.deepEqual(longtail.body.data, { written: 2, held: 0, unindexed: 2 });
  fresh.env.AI.run = run;
  assert.deepEqual((await write(fresh, "longtail", all.get("longtail")!)).body.data, { written: 0, held: 0, unindexed: 0 });
  assert.equal(fresh.vectors.size, 2);
});

test("a row this database will not take is refused aloud, not left out in silence", async () => {
  fill(old);
  const [relation] = (await readAll(old)).get("memory_relations")!;
  assert.equal((await write(fresh, "memory_relations", [{ ...relation, rel_type: "something new" }])).status, 409);
  assert.equal((await write(fresh, "memory_relations", [{ ...relation, src_id: null }])).status, 409);
  assert.equal(dump(fresh, "memory_relations").length, 0);
});

test("what runs into something else here is counted as not back, and the rest is not held up by a number of this database's own", async () => {
  fill(old);
  const all = await readAll(old);
  const [page] = all.get("notebook_pages")!;
  fresh.sqlite.prepare("INSERT INTO notebook_pages (id, namespace, name, content, created_at, updated_at) VALUES ('mine', ?, ?, 'begun here', '', '')").run(page.namespace, page.name);
  assert.deepEqual((await write(fresh, "notebook_pages", [page])).body.data, { written: 0, held: 1, unindexed: 0 });
  assert.deepEqual((fresh.sqlite.prepare("SELECT content FROM notebook_pages").all() as Row[]).map((row) => row.content), ["begun here"]);
  fresh.sqlite.exec("INSERT INTO memory_relations (src_id, dst_id, rel_type, created_at) VALUES ('here1', 'here2', 'supports', '')");
  const relations = all.get("memory_relations")!;
  assert.deepEqual((await write(fresh, "memory_relations", relations)).body.data, { written: relations.length, held: 0, unindexed: 0 });
  assert.deepEqual((await write(fresh, "memory_relations", relations)).body.data, { written: 0, held: 0, unindexed: 0 });
});

test("read a page at a time, however many there are", async () => {
  const add = old.sqlite.prepare(`INSERT INTO chat_archive (namespace, id, conversation_id, role, content, source, created_at, position, stored_at)
    VALUES ('default', ?, 'c', 'user', ?, 's', '2026-12-28T00:00:00.000Z', ?, '2026-12-28T00:00:00.000Z')`);
  for (let n = 0; n < 450; n += 1) add.run(`m${n}`, `第 ${n} 句`, n);
  old.sqlite.exec("DELETE FROM chat_archive WHERE rowid % 7 = 0");
  const rows = (await readAll(old)).get("chat_archive")!;
  assert.equal(new Set(rows.map((row) => row.id)).size, 450 - 64);
  assert.ok(!("rowid" in rows[0]) && !("backup_row" in rows[0]));
  // The words of a long day take more than one parameter of D1 can hold: indexed in parts.
  const long = rows.slice(0, 3).map((row) => ({ ...row, content: `${"很长的一段话".repeat(12_000)}${row.id}尾巴` }));
  assert.equal((await write(fresh, "chat_archive", long)).body.data.written, 3);
  assert.equal(((await searchChatArchive(fresh.env.DB, "default", { query: "尾巴" })) as any).hits.length, 3);
});

test("what was withdrawn here does not come back with an older backup, and the rest of its batch can", async () => {
  fill(old);
  const memories = (await readAll(old)).get("memories")!;
  fresh.sqlite.exec(`INSERT INTO memory_revocations (namespace, ref, pending, applying) VALUES ('default', 'memory:${memories[0].id}', 0, 0)`);
  const both = await write(fresh, "memories", memories);
  assert.deepEqual([both.status, both.body.error.type], [409, "blocked"]);
  assert.equal(dump(fresh, "memories").length, 0, "nothing of a refused batch is written");
  assert.equal((await write(fresh, "memories", [memories[0]])).status, 409);
  assert.equal((await write(fresh, "memories", [memories[1]])).body.data.written, 1);
  // Nor from the tables with no trigger of their own to keep it out: they are counted, not passed over in silence.
  const all = await readAll(old);
  for (const [table, ref] of [["memory_revisions", "memory:memory_id"], ["memory_lifecycle", "memory:memory_id"], ["memory_relations", "memory:dst_id"], ["memory_import_candidates", "candidate:candidate_id"],
    ["imported_messages", "message:id"], ["chat_archive", "message:id"], ["messages", "message:id"]]) {
    const rows = all.get(table)!;
    const [kind, column] = ref.split(":");
    fresh.sqlite.prepare("INSERT OR IGNORE INTO memory_revocations (namespace, ref, pending, applying) VALUES (?, ?, 0, 0)").run(rows[0].namespace ?? "default", `${kind}:${rows[0][column]}`);
    const { written, held } = (await write(fresh, table, rows)).body.data;
    assert.deepEqual([written, held], [rows.length - 1, 1], table);
  }
});

test("only the owner's key, only these tables, only columns there are; no keys in it", async () => {
  fill(old);
  for (const path of ["/v1/backup", "/v1/backup?all=1", "/v1/backup/rows?table=memories"]) assert.equal((await send(old, path, { key: "im-key" })).status, 401, path);
  assert.equal((await send(fresh, "/v1/backup/rows", { method: "POST", body: { table: "memories", rows: [] }, key: "im-key" })).status, 401);
  for (const table of ["chatgpt_connection", "gateway_config", "sqlite_master", "memories; DROP TABLE memories", "constructor", ""]) {
    assert.equal((await send(old, `/v1/backup/rows?table=${encodeURIComponent(table)}`)).status, 400, table);
    assert.equal((await write(fresh, table, [{ id: "x" }])).status, 400, table);
  }
  const row = { ...(await readAll(old)).get("glossary")![0], "id) VALUES (1); --": "x", newer_column: 1 };
  assert.equal((await write(fresh, "glossary", [row])).body.data.written, 1, "a column this database does not have is left behind");
  const { data } = (await send(old, "/v1/backup?all=1")).body;
  assert.equal(data.config.upstream, undefined);
  assert.ok(!JSON.stringify(data).includes("owner-key"));
});

test("the collection's files go back under their own names; nothing else can be written there", async () => {
  const bytes = new TextEncoder().encode("png bytes");
  const key = "default/2026/2026-12-23 船票-1a2b3c4d.png";
  assert.equal((await send(fresh, `/v1/backup/file?key=${encodeURIComponent(key)}`, { method: "PUT", body: bytes })).status, 200);
  assert.deepEqual([...fresh.files.keys()], [key]);
  assert.equal((await send(fresh, `/v1/backup/file?key=${encodeURIComponent(key)}`, { method: "PUT", body: new TextEncoder().encode("another") })).status, 200);
  assert.equal(new TextDecoder().decode(fresh.files.get(key)), "png bytes", "what is in the bucket already is left as it is");
  for (const bad of ["", "x.png", "default/x.png", "default/2026/a/b.png", "/2026/a.png"]) assert.equal((await send(fresh, `/v1/backup/file?key=${encodeURIComponent(bad)}`, { method: "PUT", body: bytes })).status, 400, bad);
  assert.equal((await send(fresh, `/v1/backup/file?key=${encodeURIComponent(key)}`, { method: "PUT", body: bytes, key: "im-key" })).status, 401);
  delete fresh.env.COLLECTION;
  assert.equal((await send(fresh, `/v1/backup/file?key=${encodeURIComponent(key)}`, { method: "PUT", body: bytes })).status, 503);
});

test("the day of the last backup is kept here, and is not itself part of one", async () => {
  assert.deepEqual((await send(old, "/v1/backup")).body.data, { last: null, since: null });
  const { last } = (await send(old, "/v1/backup/done", { method: "POST" })).body.data;
  assert.equal((await send(old, "/v1/backup")).body.data.last, last);
  assert.equal((await readAll(old)).get("processing_cursors")!.length, 0);
});

test("the zip: read back as written, by others too, past 4 GB and 65535 files", async () => {
  const text = { encode: (words: string) => new TextEncoder().encode(words) as Uint8Array<ArrayBuffer> };
  const make = async (names: string[], start = 0) => {
    const parts: Blob[] = [];
    const zip = zipWriter((part) => { parts.push(new Blob([part])); }, start);
    for (const name of names) await zip.add(name, name.endsWith(".bin") ? new Blob([`内容 ${name}`]) : text.encode(`内容 ${name}`));
    await zip.close();
    return new Blob(parts);
  };
  assert.equal(zipCrc(text.encode("123456789")), 0xcbf43926);
  const names = ["data/a-0001.jsonl", "files/default/2026/2026-12-23 船票-1a2b3c4d.bin", "空.txt"];
  const entries = await zipOpen(await make(names));
  assert.deepEqual(entries.map((entry) => entry.name), names);
  for (const entry of entries) assert.equal(await (await entry.blob()).text(), `内容 ${entry.name}`);
  const many = await zipOpen(await make(Array.from({ length: 65_540 }, (_, n) => `${n}.txt`)));
  assert.deepEqual([many.length, await (await many[65_539].blob()).text()], [65_540, "内容 65539.txt"]);
  // As if 5 GB came before it: a file whose first 5 GB are nothing, without holding them.
  const ahead = 5 * 1024 ** 3;
  const tail = await make(names, ahead);
  const far = { size: ahead + tail.size, slice: (from: number, to: number) => tail.slice(Math.max(0, from - ahead), to - ahead) } as unknown as Blob;
  assert.equal(await (await (await zipOpen(far))[1].blob()).text(), `内容 ${names[1]}`);
  await assert.rejects(zipOpen(new Blob(["not a zip at all, just words"])));
});

/** The admin page's own script, talking to one of the two homes. */
function pageOf(at: Home, trouble?: (path: string, method: string) => Response | undefined) {
  const saved: Blob[] = [];
  const asked: string[] = [];
  const app = runInNewContext(`${ADMIN_APP_SCRIPT}\nmemoryAdmin();`, {
    fetch: async (url: string, options: any = {}) => {
      const path = url.replace("https://aelios.test", "");
      asked.push(`${options.method ?? "GET"} ${path}`);
      const failed = trouble?.(path, options.method ?? "GET");
      if (failed) return failed;
      const body = options.body instanceof Blob ? new Uint8Array(await options.body.arrayBuffer()) : options.body;
      return worker.fetch(new Request(`https://aelios.test${path}`, { ...options, body, headers: { ...options.headers, ...(options.body instanceof Blob ? { "content-length": String(options.body.size) } : {}) } }), at.env, { waitUntil() {} } as any);
    },
    Blob, Response, URL: { createObjectURL: (blob: Blob) => { saved.push(blob); return "blob:1"; }, revokeObjectURL() {} }, TextEncoder, TextDecoder, DataView, DecompressionStream, Date, console,
    localStorage: { getItem: () => null, setItem() {} }, location: { origin: "https://aelios.test" }, navigator: {},
    document: { documentElement: { dataset: {} }, body: { appendChild() {} }, createElement: () => ({ click() {}, remove() {} }) },
    window: { setTimeout: (run: () => void) => run(), confirm: () => true }
  });
  app.icons = () => {};
  app.apiKey = "owner-key";
  return { app, saved, asked };
}

test("on the page: one file out of the old one, and into a new one everything, files and helpers too", async () => {
  fill(old);
  const [item] = dump(old, "collection_items");
  for (const row of dump(old, "collection_items")) old.sqlite.prepare("UPDATE collection_items SET id = ?, object_key = ?, size = 9, type = 'image/png' WHERE id = ?")
    .run(`col_${(row.id === item.id ? "a" : "b").repeat(32)}`, `${row.namespace}/2026/2026-12-23 船票-${row.id === item.id ? "a" : "b"}.png`, row.id);
  const lost = `col_${"b".repeat(32)}`;
  const originals = new Map([[`${item.namespace}/2026/2026-12-23 船票-a.png`, "png bytes"]]);
  old.env.COLLECTION.get = async (key: string) => originals.has(key) ? { size: 9, httpEtag: '"e"', body: new TextEncoder().encode(originals.get(key)) } : null;
  old.sqlite.prepare("INSERT INTO gateway_config (id, config_json, updated_at) VALUES (1, ?, '')").run(JSON.stringify({ version: 3, upstream: { address: "c1".repeat(16) },
    identities: [{ slug: "default", keys: ["CHATBOX_API_KEY"], models: ["m"], userName: "小满", assistantName: "阿舟" }], settings: { DREAM_TIME_ZONE: "Asia/Shanghai" } }));

  // The line drops once in the middle: tried again, and nothing is missing for it.
  let drops = 1;
  const from = pageOf(old, (path) => { if (path.includes("table=memories&") && drops-- > 0) throw new TypeError("Failed to fetch"); return undefined; });
  await from.app.runBackup();
  assert.equal(from.app.backup.result.ok, true, from.app.backup.result.text);
  assert.match(from.app.backup.result.text, /找不到/, "one whose original is gone is named");
  assert.ok(from.app.backup.last && !from.app.backup.run);
  const [zip] = from.saved;
  const entries = await zipOpen(zip);
  const read = async (name: string) => (await entries.find((entry) => entry.name === name)!.blob()).text();
  assert.match(await read("chats/default/chat_ar.txt").catch(() => read(entries.find((entry) => entry.name.startsWith("chats/default/"))!.name)), /小满：第 1 条/, "to be read without Aelios");
  assert.equal(await read(`files/${item.namespace}/2026/2026-12-23 船票-a.png`), "png bytes");
  const whole = await zip.text();
  assert.ok(!whole.includes("owner-key") && !whole.includes("c1".repeat(16)), "no key, and not this account's address");

  invalidateSettingsCache();
  const into = pageOf(fresh);
  await into.app.pickBackup(new File([zip], "aelios-2026-12-28.zip"));
  assert.equal(into.app.backup.found.made.files, 1);
  await into.app.runRestore();
  assert.equal(into.app.backup.result.ok, true, into.app.backup.result.text);
  for (const name of Object.keys(BACKUP_TABLES).filter((one) => one !== "collection_items")) assert.deepEqual(dump(fresh, name), dump(old, name), name);
  assert.deepEqual(dump(fresh, "collection_items"), dump(old, "collection_items").filter((row) => row.id !== lost), "one without its original is not put in as if it had one");
  assert.equal(new TextDecoder().decode([...fresh.files.values()][0]), "png bytes");
  const config = JSON.parse((fresh.sqlite.prepare("SELECT config_json FROM gateway_config").get() as Row).config_json);
  assert.deepEqual([config.identities[0].assistantName, config.settings.DREAM_TIME_ZONE, config.upstream], ["阿舟", "Asia/Shanghai", undefined]);

  // Once more, over what is there: nothing changes.
  const rows = JSON.stringify(Object.keys(BACKUP_TABLES).map((name) => dump(fresh, name)));
  await into.app.pickBackup(new File([zip], "again.zip"));
  await into.app.runRestore();
  assert.match(into.app.backup.result.text, /写入 0 条/);
  assert.equal(JSON.stringify(Object.keys(BACKUP_TABLES).map((name) => dump(fresh, name))), rows);
  // A piece of it missing, a piece gone bad, or made by a newer Aelios: said, not passed over.
  const remade = async (change: (name: string, text: string) => string | null) => {
    const parts: any[] = [];
    const out = zipWriter((part) => { parts.push(part); });
    for (const entry of entries) { const body = change(entry.name, await (await entry.blob()).text()); if (body !== null) await out.add(entry.name, new Blob([body])); }
    await out.close();
    return new Blob(parts);
  };
  const bent = new Uint8Array(await zip.arrayBuffer());
  const at = new TextDecoder("latin1").decode(bent).indexOf('"namespace"', new TextDecoder("latin1").decode(bent).indexOf("data/glossary-"));
  bent[at + 1] ^= 1;
  for (const [broken, said] of [
    [await remade((name, text) => name.startsWith("data/glossary-") ? null : text), /不完整.*黑话/],
    [new Blob([bent]), /damaged/],
    [await remade((name, text) => name === "backup.json" ? text.replace('"tables": {', '"tables": { "newer_table": 2,') : text), /请先更新/]
  ] as [Blob, RegExp][]) {
    await into.app.pickBackup(new File([broken], "broken.zip"));
    await into.app.runRestore();
    assert.equal(into.app.backup.result.ok, false);
    assert.match(into.app.backup.result.text, said);
  }
  await into.app.pickBackup(new File(["something else"], "photo.zip"));
  assert.deepEqual([into.app.backup.found, into.app.backup.result.ok], [null, false]);
});

test("on the page: stopped or broken off, no half backup is saved and none is counted", async () => {
  fill(old);
  const { app, saved } = pageOf(old, (path) => { if (path.includes("table=glossary")) app.backup.run.stop = true; return undefined; });
  await app.runBackup();
  assert.deepEqual([app.backup.result.ok, saved.length, app.backup.run], [false, 0, null]);
  const broken = pageOf(old, (path) => path.includes("table=glossary") ? new Response("{}", { status: 500 }) : undefined);
  await broken.app.runBackup();
  assert.deepEqual([broken.app.backup.result.ok, broken.saved.length], [false, 0]);
  assert.equal((await send(old, "/v1/backup")).body.data.last, null);
  // The home page says so when it has been a while, and not to someone who has just begun.
  const day = 86_400_000;
  const due = (last: number | null, since: number | null) => { Object.assign(app.backup, { loaded: true, last: last && new Date(Date.now() - last * day).toISOString(), since: since && new Date(Date.now() - since * day).toISOString() }); return app.backupDue(); };
  assert.deepEqual([due(null, null), due(null, 3), due(null, 20), due(5, 90), due(31, 90)], [false, false, true, false, true]);
  app.backupLater();
  assert.equal(app.backupDue(), false);
});
