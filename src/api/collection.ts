import { authenticate } from "../auth/apiKey";
import { requireScope } from "../auth/scopes";
import {
  beginCollectionItem,
  COLLECTION_FILE_MAX,
  COLLECTION_SHOWN_INLINE,
  CollectionError,
  type CollectionItem,
  type CollectionRow,
  collectionName,
  collectionTicket,
  dropCollectionItem,
  finishCollectionItem,
  forgetCollectionItem,
  getCollectionItem,
  getCollectionItemByClientKey,
  getCollectionItemByTicket,
  JournalError,
  listCollectionItems,
  staleCollectionItems,
  updateCollectionItem
} from "../db/v2";
import { readDreamTimeZone } from "../memory/dreamEnv";
import type { Env } from "../types";
import { json, openAiError } from "../utils/json";
import { namespaceMismatch, readJsonObject, readNonNegativeInt, readPositiveInt, readString, resolveNamespace } from "../utils/request";
import { formatDateLabel } from "../utils/time";

// 收藏：她想留着的图片、视频和文件。面板「收藏」和别的程序 (127号公寓) 用，没有 MCP 工具，模型看不到。
// 文件直接从请求流进 R2 (绑定 COLLECTION)，不在 Worker 里过一遍，多大都不费 CPU。
//
//   GET    /v1/collection                 列表；?client_key= 查某一件收没收。storage: false 表示没绑 R2
//   POST   /v1/collection?name=&date=     正文就是文件本身
//   GET    /v1/collection/:id             一件
//   PATCH  /v1/collection/:id             背面的字、日期、名字、小图
//   DELETE /v1/collection/:id
//   POST   /v1/collection/:id/ticket      几小时内有效的网址，给 <img>、<video> 和下载用
//   GET    /v1/collection/:id/file        原文件；带钥匙，或带 ?ticket=

const NO_STORAGE = "Collection storage is off: bind an R2 bucket to this Worker as COLLECTION";

const TYPE_BY_EXT: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp",
  svg: "image/svg+xml", heic: "image/heic", mp4: "video/mp4", m4v: "video/x-m4v", webm: "video/webm", mov: "video/quicktime",
  mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", wav: "audio/wav", flac: "audio/flac", amr: "audio/amr",
  pdf: "application/pdf", txt: "text/plain", md: "text/markdown", html: "text/html", htm: "text/html", json: "application/json",
  csv: "text/csv", zip: "application/zip"
};

function typeOf(header: string | null, name: string): string {
  const given = (header ?? "").split(";")[0].trim().toLowerCase();
  const known = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(given) && given !== "application/octet-stream" ? given : "";
  return known || TYPE_BY_EXT[(name.split(".").pop() ?? "").toLowerCase()] || "application/octet-stream";
}

function shown(item: CollectionItem | CollectionRow): CollectionItem {
  const { object_key: _key, state: _state, ...rest } = item as CollectionRow;
  return rest;
}

/** R2 里欠着没删的，一点点还：每次添加、删除之后和每天夜里。没删成的留在目录里，下次再来。 */
export async function clearStaleCollection(env: Env): Promise<void> {
  const bucket = env.COLLECTION;
  if (!bucket) return;
  for (const { id, object_key } of await staleCollectionItems(env.DB)) {
    await bucket.delete(object_key);
    await forgetCollectionItem(env.DB, id);
  }
}

function clearLater(env: Env, ctx: ExecutionContext): void {
  ctx.waitUntil(clearStaleCollection(env).catch((error) => console.error("collection: could not clear old files", { error: String(error) })));
}

async function upload(request: Request, env: Env, ctx: ExecutionContext, url: URL, namespace: string): Promise<Response> {
  const refuse = async (message: string, status: number) => {
    await request.body?.cancel().catch(() => {});
    return openAiError(message, status);
  };
  const bucket = env.COLLECTION;
  if (!bucket) return refuse(NO_STORAGE, 503);
  const length = Number(request.headers.get("content-length") ?? Number.NaN);
  if (!request.body || !Number.isSafeInteger(length) || length <= 0) return refuse("The request body must be the file, with a Content-Length", 411);
  if (length > COLLECTION_FILE_MAX) return refuse(`A file is at most ${COLLECTION_FILE_MAX / 1024 / 1024} MB`, 413);

  const name = collectionName(url.searchParams.get("name") ?? undefined);
  const type = typeOf(request.headers.get("content-type"), name);
  let begun: Awaited<ReturnType<typeof beginCollectionItem>>;
  try {
    begun = await beginCollectionItem(env.DB, {
      namespace,
      name,
      type,
      date: readString(url.searchParams.get("date")) ?? formatDateLabel(new Date(), readDreamTimeZone(env)),
      note: url.searchParams.get("note") ?? "",
      source: readString(url.searchParams.get("source"))?.slice(0, 40) || "human",
      clientKey: readString(url.searchParams.get("client_key"))
    });
  } catch (error) {
    if (error instanceof CollectionError) return refuse(error.message, 400);
    throw error;
  }
  const { item, created } = begun;
  if (!created) {
    await request.body.cancel().catch(() => {});
    return json({ data: shown(item), created: false });
  }

  let size: number;
  try {
    const object = await bucket.put(item.object_key, request.body, { httpMetadata: { contentType: type } });
    if (!object) throw new Error("R2 did not keep the file");
    size = object.size;
  } catch (error) {
    console.error("collection: could not write to R2", { error: String(error) });
    await dropCollectionItem(env.DB, item.id);
    clearLater(env, ctx);
    return openAiError("The file could not be saved; try again", 502, "api_error");
  }
  if (!(await finishCollectionItem(env.DB, item.id, size))) {
    // 写的时候目录里那一行已经不要了：刚写的这份也不留。
    await bucket.delete(item.object_key).catch(() => {});
    return openAiError("The file could not be saved; try again", 409);
  }
  clearLater(env, ctx);
  return json({ data: shown({ ...item, size }), created: true }, { status: 201 });
}

/** 要哪一段。null：没要，或写法不认得 (照规矩给整个文件)；"outside"：要的那段文件里没有。 */
function rangeOf(header: string | null, size: number): { offset: number; length: number } | "outside" | null {
  const [, from, to] = header?.match(/^bytes=(\d*)-(\d*)$/) ?? [];
  if (from === undefined || (!from && !to)) return null;
  const offset = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
  if (from && to && Number(to) < offset) return null;
  return offset <= end ? { offset, length: end - offset + 1 } : "outside";
}

async function sendFile(request: Request, env: Env, url: URL, item: CollectionRow): Promise<Response> {
  const bucket = env.COLLECTION;
  if (!bucket) return openAiError(NO_STORAGE, 503);
  const headers = new Headers({
    "accept-ranges": "bytes",
    // 只许这台浏览器自己存；共享缓存不留。
    "cache-control": "private, max-age=86400",
    // 直接打开也只是一个什么都不能做的文档：不能跑脚本，碰不到后台页面存着的钥匙。
    "content-security-policy": "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin"
  });
  // 播放器只认 416 是「没有这一段」；R2 自己的故障照样报出去，播放器会再试。
  const range = rangeOf(request.headers.get("range"), item.size);
  if (range === "outside") return new Response(null, { status: 416, headers: { "content-range": `bytes */${item.size}` } });
  const object: R2ObjectBody | R2Object | null = await bucket.get(item.object_key, { ...(range ? { range } : {}), onlyIf: request.headers });
  if (!object) return openAiError("The file is no longer in storage", 404);
  headers.set("etag", object.httpEtag);
  if (!("body" in object)) {
    const unchanged = request.headers.has("if-none-match") || request.headers.has("if-modified-since");
    return new Response(null, { status: unchanged ? 304 : 412, headers });
  }

  const inline = COLLECTION_SHOWN_INLINE.test(item.type) && url.searchParams.get("download") !== "1";
  headers.set("content-type", inline || item.type === "image/svg+xml" ? item.type : "application/octet-stream");
  headers.set("content-disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(item.name)}`);
  if (range) {
    headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${object.size}`);
    headers.set("content-length", String(range.length));
    return new Response(object.body, { status: 206, headers });
  }
  headers.set("content-length", String(object.size));
  return new Response(object.body, { headers });
}

export async function handleCollectionApi(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const [, , rawId, action, ...more] = url.pathname.split("/").filter(Boolean);
  const id = rawId && /^col_[0-9a-f]{32}$/.test(rawId) ? rawId : undefined;
  if (more.length || (rawId && !id)) return openAiError("Not found", 404);

  // 带票的网址：<img>、<video> 和浏览器自己的下载带不了 Authorization 头。
  const ticket = url.searchParams.get("ticket");
  if (id && action === "file" && ticket !== null && request.method === "GET") {
    const item = await getCollectionItemByTicket(env.DB, { id, ticket });
    return item ? sendFile(request, env, url, item) : openAiError("This link has expired", 403);
  }

  const auth = await authenticate(request, env);
  if (!auth.ok) return openAiError("Unauthorized", 401, "authentication_error");
  const mismatch = namespaceMismatch(request, auth.profile, url.searchParams.get("namespace"));
  if (mismatch) return openAiError(mismatch, 409, "namespace_mismatch");
  const namespace = resolveNamespace(auth.profile, url.searchParams.get("namespace"));
  const reading = request.method === "GET" || action === "ticket";
  const scopeError = requireScope(auth.profile, reading ? "memory:read" : "memory:write");
  if (scopeError) return scopeError;

  try {
    if (!id) {
      if (request.method === "POST") return await upload(request, env, ctx, url, namespace);
      if (request.method !== "GET") return openAiError("Not found", 404);
      const storage = Boolean(env.COLLECTION);
      const clientKey = readString(url.searchParams.get("client_key"));
      if (clientKey) {
        const item = await getCollectionItemByClientKey(env.DB, { namespace, clientKey });
        return json({ data: item ? [item] : [], storage });
      }
      const limit = readPositiveInt(url.searchParams.get("limit"), 40, 100);
      const offset = readNonNegativeInt(url.searchParams.get("offset") ?? 0, 0, 1_000_000);
      const page = await listCollectionItems(env.DB, { namespace, limit, offset });
      return json({ data: page.rows, storage, paging: { limit, has_more: page.hasMore, next_offset: page.hasMore ? offset + limit : null } });
    }

    if (action === "ticket" && request.method === "POST") {
      const made = await collectionTicket(env.DB, { namespace, id });
      if (!made) return openAiError("Item not found", 404);
      return json({ data: { url: `/v1/collection/${id}/file?ticket=${made.ticket}`, expires_at: new Date(made.until).toISOString() } });
    }
    if (request.method === "GET" && (!action || action === "file")) {
      const item = await getCollectionItem(env.DB, { namespace, id });
      if (!item) return openAiError("Item not found", 404);
      return action === "file" ? await sendFile(request, env, url, item) : json({ data: shown(item) });
    }
    if (action) return openAiError("Not found", 404);
    if (request.method === "PATCH") {
      const body = await readJsonObject(request);
      if (!body) return openAiError("Request body must be a JSON object", 400);
      const text = (value: unknown) => (typeof value === "string" ? value : undefined);
      const item = await updateCollectionItem(env.DB, {
        namespace,
        id,
        note: text(body.note),
        date: body.date,
        name: text(body.name),
        thumb: text(body.thumb),
        width: typeof body.width === "number" ? body.width : undefined,
        height: typeof body.height === "number" ? body.height : undefined
      });
      return item ? json({ data: item }) : openAiError("Item not found", 404);
    }
    if (request.method === "DELETE") {
      const item = await getCollectionItem(env.DB, { namespace, id });
      if (!item || !(await dropCollectionItem(env.DB, id))) return openAiError("Item not found", 404);
      clearLater(env, ctx);
      return json({ data: { id, deleted: true } });
    }
  } catch (error) {
    if (error instanceof CollectionError || error instanceof JournalError) return openAiError(error.message, 400);
    throw error;
  }
  return openAiError("Not found", 404);
}
