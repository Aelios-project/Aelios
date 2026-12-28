import { newId } from "../../utils/ids";
import { nowIso } from "../../utils/time";
import { isJournalDate } from "./journal";

// =====================================================================
// 收藏 collection：她想留着的图片、视频和文件。表见 migrations/0042_collection.sql，文件在 R2 (env.COLLECTION)。
// 不进召回、不进 wake_up、没有 MCP 工具；retention、Dream、rolling 等任何自动流程都不读这张表。
// 这一层只管目录；往 R2 写和删在 src/api/collection.ts。
// =====================================================================

/** Cloudflare 免费和专业版一次请求最多 100 MB，留一点余量。 */
export const COLLECTION_FILE_MAX = 95 * 1024 * 1024;
export const COLLECTION_NOTE_MAX = 2000;
export const COLLECTION_NAME_MAX = 120;
export const COLLECTION_THUMB_MAX = 60_000;
export const COLLECTION_CLIENT_KEY_MAX = 200;
/** 浏览器里能直接放的类型。别的一律当附件下载：里面可能有脚本，不能在后台页面这个网址下打开。 */
export const COLLECTION_SHOWN_INLINE = /^(?:image\/(?:png|jpeg|gif|webp|avif|bmp)|video\/(?:mp4|webm|quicktime|ogg|x-m4v)|audio\/(?:mpeg|mp4|aac|ogg|wav|x-wav|webm|flac|x-m4a|amr))$/;
const TICKET_MS = 6 * 3_600_000;
const STALE_WRITE_MS = 24 * 3_600_000;

export interface CollectionItem {
  id: string;
  namespace: string;
  serial: number;
  name: string;
  type: string;
  size: number;
  width: number | null;
  height: number | null;
  note: string;
  item_date: string;
  source: string;
  client_key: string | null;
  thumb: string | null;
  created_at: string;
}

export interface CollectionRow extends CollectionItem {
  object_key: string;
  state: "writing" | "kept" | "gone";
}

/** 名字、日期、背面的字不合规矩：message 原样给对方。 */
export class CollectionError extends Error {}

const SHOWN = "id, namespace, serial, name, type, size, width, height, note, item_date, source, client_key, thumb, created_at";

// biome-ignore lint/suspicious/noControlCharactersInRegex: 名字里的控制字符要去掉
const NAME_UNSAFE = /[\\/\u0000-\u001f\u007f<>:"|?*]|\p{Cs}/gu;

/** 能当文件名的名字：不带路径、引号、控制字符和半个字符 (\p{Cs}，编不进网址)。空的叫 file。 */
export function collectionName(raw: string | undefined): string {
  const name = Array.from(((raw ?? "").split(/[\\/]/).pop() ?? "").replace(NAME_UNSAFE, "").trim());
  if (name.length <= COLLECTION_NAME_MAX) return name.join("").replace(/^\.+/, "") || "file";
  // 太长时截前面，后缀留着。
  const ext = name.join("").match(/\.[A-Za-z0-9]{1,8}$/)?.[0] ?? "";
  return name.slice(0, COLLECTION_NAME_MAX - ext.length).join("") + ext;
}

export function checkCollectionDate(value: unknown): string {
  if (!isJournalDate(value)) throw new CollectionError("date must be YYYY-MM-DD");
  return value;
}

function objectKey(namespace: string, id: string, name: string, date: string): string {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot) : "";
  const stem = Array.from(dot > 0 ? name.slice(0, dot) : name).slice(0, 60).join("");
  const space = namespace.replace(NAME_UNSAFE, "_").slice(0, 80) || "default";
  return `${space}/${date.slice(0, 4)}/${date} ${stem}-${id.slice(-8)}${ext}`;
}

async function byClientKey(db: D1Database, namespace: string, clientKey: string): Promise<CollectionRow | null> {
  return db
    .prepare(`SELECT ${SHOWN}, object_key, state FROM collection_items WHERE namespace = ? AND client_key = ? AND state != 'gone'`)
    .bind(namespace, clientKey)
    .first<CollectionRow>();
}

/**
 * 记下要收的这一件 (state writing)，再由调用方把文件写进 R2，写好了叫 finishCollectionItem。
 * 同一个 clientKey 已经收着时返回那一件 (created: false)。上次写到一半断掉的，换成这一次的。
 */
export async function beginCollectionItem(
  db: D1Database,
  input: { namespace: string; name: string; type: string; date: string; note?: string; source: string; clientKey?: string | null }
): Promise<{ item: CollectionRow; created: boolean }> {
  const clientKey = input.clientKey || null;
  if (clientKey && clientKey.length > COLLECTION_CLIENT_KEY_MAX) {
    throw new CollectionError(`client_key is at most ${COLLECTION_CLIENT_KEY_MAX} characters`);
  }
  const date = checkCollectionDate(input.date);
  const note = checkNote(input.note ?? "");
  if (clientKey) {
    const had = await byClientKey(db, input.namespace, clientKey);
    if (had?.state === "kept") return { item: had, created: false };
    // 只换还没写完的：看的这一眼里它要是刚写完，下面 OR IGNORE 会让给它，这一次请对方再试。
    if (had) await db.prepare("UPDATE collection_items SET state = 'gone' WHERE id = ? AND state = 'writing'").bind(had.id).run();
  }
  const id = newId("col");
  const key = objectKey(input.namespace, id, input.name, date);
  // OR IGNORE：同一个键同时收两次，后一次什么都不写。
  await db
    .prepare(
      `INSERT OR IGNORE INTO collection_items (id, namespace, serial, name, type, note, item_date, source, client_key, object_key, state, created_at)
       SELECT ?, ?, COALESCE(MAX(serial), 0) + 1, ?, ?, ?, ?, ?, ?, ?, 'writing', ? FROM collection_items WHERE namespace = ?`
    )
    .bind(id, input.namespace, input.name, input.type, note, date, input.source, clientKey, key, nowIso(), input.namespace)
    .run();
  const item = await db.prepare(`SELECT ${SHOWN}, object_key, state FROM collection_items WHERE id = ?`).bind(id).first<CollectionRow>();
  if (!item) throw new CollectionError("This file is already being saved; try again in a moment");
  return { item, created: true };
}

/** 文件写进 R2 了。false：写的时候这一件已经不要了，调用方去删掉刚写的那份。 */
export async function finishCollectionItem(db: D1Database, id: string, size: number): Promise<boolean> {
  const done = await db.prepare("UPDATE collection_items SET state = 'kept', size = ? WHERE id = ? AND state = 'writing'").bind(size, id).run();
  return (done.meta?.changes ?? 0) > 0;
}

/** 不要了：先从目录里拿掉，R2 里那份由 staleCollectionItems 带出来删。 */
export async function dropCollectionItem(db: D1Database, id: string): Promise<boolean> {
  const done = await db
    .prepare("UPDATE collection_items SET state = 'gone', ticket = NULL, ticket_until = NULL, thumb = NULL WHERE id = ? AND state != 'gone'")
    .bind(id)
    .run();
  return (done.meta?.changes ?? 0) > 0;
}

/** R2 里还欠着没删的：不要了的，和写了一天都没写完的。 */
export async function staleCollectionItems(db: D1Database, limit = 20): Promise<{ id: string; object_key: string }[]> {
  const before = new Date(Date.now() - STALE_WRITE_MS).toISOString();
  await db.prepare("UPDATE collection_items SET state = 'gone' WHERE state = 'writing' AND created_at < ?").bind(before).run();
  const found = await db
    .prepare("SELECT id, object_key FROM collection_items WHERE state = 'gone' ORDER BY created_at LIMIT ?")
    .bind(limit)
    .all<{ id: string; object_key: string }>();
  return found.results ?? [];
}

/** R2 里那份删掉了，这一行也可以走了。 */
export async function forgetCollectionItem(db: D1Database, id: string): Promise<void> {
  await db.prepare("DELETE FROM collection_items WHERE id = ? AND state = 'gone'").bind(id).run();
}

export async function getCollectionItem(db: D1Database, input: { namespace: string; id: string }): Promise<CollectionRow | null> {
  return db
    .prepare(`SELECT ${SHOWN}, object_key, state FROM collection_items WHERE namespace = ? AND id = ? AND state = 'kept'`)
    .bind(input.namespace, input.id)
    .first<CollectionRow>();
}

export async function getCollectionItemByClientKey(db: D1Database, input: { namespace: string; clientKey: string }): Promise<CollectionItem | null> {
  return db
    .prepare(`SELECT ${SHOWN} FROM collection_items WHERE namespace = ? AND client_key = ? AND state = 'kept'`)
    .bind(input.namespace, input.clientKey)
    .first<CollectionItem>();
}

/** 新的在前：先按是哪天的，同一天的按第几枚。 */
export async function listCollectionItems(
  db: D1Database,
  input: { namespace: string; limit: number; offset: number }
): Promise<{ rows: CollectionItem[]; hasMore: boolean }> {
  const found = await db
    .prepare(
      `SELECT ${SHOWN} FROM collection_items WHERE namespace = ? AND state = 'kept'
       ORDER BY item_date DESC, serial DESC LIMIT ? OFFSET ?`
    )
    .bind(input.namespace, input.limit + 1, input.offset)
    .all<CollectionItem>();
  const rows = found.results ?? [];
  return { rows: rows.slice(0, input.limit), hasMore: rows.length > input.limit };
}

function checkNote(note: string): string {
  if (Array.from(note).length > COLLECTION_NOTE_MAX) throw new CollectionError(`note is at most ${COLLECTION_NOTE_MAX} characters`);
  return note;
}

function checkThumb(thumb: string): string {
  if (thumb.length > COLLECTION_THUMB_MAX || !/^data:image\/(?:webp|jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(thumb)) {
    throw new CollectionError(`thumb must be a base64 webp, jpeg or png data URL of at most ${COLLECTION_THUMB_MAX} characters`);
  }
  return thumb;
}

const side = (value: number): number | null => (Number.isFinite(value) && value >= 1 && value <= 100_000 ? Math.round(value) : null);

/** 改背面的字、日期、名字，或补上小图。没给的不动。 */
export async function updateCollectionItem(
  db: D1Database,
  input: { namespace: string; id: string; note?: string; date?: unknown; name?: string; thumb?: string; width?: number; height?: number }
): Promise<CollectionItem | null> {
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  const set = (column: string, value: string | number | null) => { sets.push(`${column} = ?`); values.push(value); };
  if (input.note !== undefined) set("note", checkNote(input.note));
  if (input.date !== undefined) set("item_date", checkCollectionDate(input.date));
  if (input.name !== undefined) set("name", collectionName(input.name));
  if (input.thumb !== undefined) set("thumb", checkThumb(input.thumb));
  if (input.width !== undefined && input.height !== undefined) { set("width", side(input.width)); set("height", side(input.height)); }
  if (sets.length) {
    await db
      .prepare(`UPDATE collection_items SET ${sets.join(", ")} WHERE namespace = ? AND id = ? AND state = 'kept'`)
      .bind(...values, input.namespace, input.id)
      .run();
  }
  return db
    .prepare(`SELECT ${SHOWN} FROM collection_items WHERE namespace = ? AND id = ? AND state = 'kept'`)
    .bind(input.namespace, input.id)
    .first<CollectionItem>();
}

/** 一张几小时内有效的票，拿着它不用钥匙也能看这一件。没过期的旧票只延长、不换新，别的设备正放着的视频不会断。 */
export async function collectionTicket(db: D1Database, input: { namespace: string; id: string }): Promise<{ ticket: string; until: number } | null> {
  const now = Date.now();
  const row = await db
    .prepare("SELECT ticket, ticket_until FROM collection_items WHERE namespace = ? AND id = ? AND state = 'kept'")
    .bind(input.namespace, input.id)
    .first<{ ticket: string | null; ticket_until: number | null }>();
  if (!row) return null;
  if (row.ticket && row.ticket_until && row.ticket_until > now + 3_600_000) return { ticket: row.ticket, until: row.ticket_until };
  const ticket = row.ticket && row.ticket_until && row.ticket_until > now ? row.ticket : `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");
  const until = now + TICKET_MS;
  await db.prepare("UPDATE collection_items SET ticket = ?, ticket_until = ? WHERE id = ? AND state = 'kept'").bind(ticket, until, input.id).run();
  return { ticket, until };
}

export async function getCollectionItemByTicket(db: D1Database, input: { id: string; ticket: string }): Promise<CollectionRow | null> {
  if (!/^[0-9a-f]{64}$/.test(input.ticket)) return null;
  return db
    .prepare(`SELECT ${SHOWN}, object_key, state FROM collection_items WHERE id = ? AND ticket = ? AND ticket_until > ? AND state = 'kept'`)
    .bind(input.id, input.ticket, Date.now())
    .first<CollectionRow>();
}
