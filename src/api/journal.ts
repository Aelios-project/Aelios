import { authenticate } from "../auth/apiKey";
import { requireScope } from "../auth/scopes";
import {
  deleteJournalEntry,
  getJournalEntry,
  JOURNAL_CLIENT_KEY_MAX,
  JournalError,
  listJournalEntries,
  searchJournalEntries,
  writeJournalEntry
} from "../db/v2";
import type { Env } from "../types";
import { json, openAiError } from "../utils/json";
import { readJsonObject, readNonNegativeInt, readPositiveInt, readString, resolveNamespace } from "../utils/request";
import { neutralizeMemoryTags } from "../utils/sanitize";
import { journalEntryDate } from "./mcp/handlers/journal";

// 手记：面板「更多 → 手记」和别的程序用。MCP 那边是 journal 工具，两边走同一个 db 层 (src/db/v2/journal.ts)。
// 只增不改：没有 PATCH，也没有清空整本的 DELETE；删只按 id 删一条。
export async function handleJournalApi(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  if (!auth.ok) return openAiError("Unauthorized", 401, "authentication_error");

  const url = new URL(request.url);
  const namespace = resolveNamespace(auth.profile, url.searchParams.get("namespace"));
  const parts = url.pathname.split("/").filter(Boolean);

  try {
    let id: string | undefined;
    try {
      id = parts[2] ? decodeURIComponent(parts[2]) : undefined;
    } catch {
      return openAiError("Invalid journal entry id", 400);
    }
    if (request.method === "GET") {
      const scopeError = requireScope(auth.profile, "memory:read");
      if (scopeError) return scopeError;
      if (id) {
        const entry = await getJournalEntry(env.DB, { namespace, id });
        if (!entry) return openAiError("Journal entry not found", 404);
        return json({ data: entry });
      }
      const limit = readPositiveInt(url.searchParams.get("limit"), 20, 100);
      const offset = readNonNegativeInt(url.searchParams.get("offset") ?? 0, 0, 1_000_000);
      const day = readString(url.searchParams.get("date"));
      const range = { from: readString(url.searchParams.get("from")) ?? day, to: readString(url.searchParams.get("to")) ?? day };
      const query = readString(url.searchParams.get("q"));
      const page = query
        ? await searchJournalEntries(env.DB, { namespace, query, ...range, limit, offset })
        : await listJournalEntries(env.DB, { namespace, ...range, limit, offset });
      return json({ data: page.rows, paging: { limit, has_more: page.hasMore, next_offset: page.nextOffset } });
    }

    const scopeError = requireScope(auth.profile, "memory:write");
    if (scopeError) return scopeError;

    if (request.method === "POST" && !id) {
      const body = await readJsonObject(request);
      if (!body) return openAiError("Request body must be a JSON object", 400);
      // Admin page and API keys share this route: neutralize forged tags only (lossless), no redaction.
      const rawContent = readString(body.content);
      const content = rawContent && neutralizeMemoryTags(rawContent);
      if (!content) return openAiError("content is required", 400);
      const clientKey = readString(body.client_key);
      if (clientKey && clientKey.length > JOURNAL_CLIENT_KEY_MAX) {
        return openAiError(`client_key is at most ${JOURNAL_CLIENT_KEY_MAX} characters`, 400);
      }
      const { entry, created } = await writeJournalEntry(env.DB, {
        namespace: resolveNamespace(auth.profile, body.namespace ?? url.searchParams.get("namespace")),
        content,
        entryDate: journalEntryDate(env, body.date),
        source: readString(body.source)?.slice(0, 40) || "human",
        clientKey
      });
      // The same client_key again: the one already there, unchanged.
      return json({ data: entry, created }, { status: created ? 201 : 200 });
    }

    if (request.method === "DELETE" && id) {
      const deleted = await deleteJournalEntry(env.DB, { namespace, id });
      if (!deleted) return openAiError("Journal entry not found", 404);
      return json({ data: { id, deleted: true } });
    }
  } catch (error) {
    if (error instanceof JournalError) return openAiError(error.message, 400);
    throw error;
  }

  return openAiError("Not found", 404);
}
