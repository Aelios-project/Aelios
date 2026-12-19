import {
  deleteJournalEntry,
  getJournalEntry,
  JOURNAL_CONTENT_MAX,
  JournalError,
  type JournalEntryRow,
  type JournalPage,
  journalPreview,
  journalQueryTerms,
  isJournalDate,
  listJournalEntries,
  searchJournalEntries,
  writeJournalEntry
} from "../../../db/v2";
import { readDreamTimeZoneFromEnv } from "../../../memory/dreamEnv";
import type { Env, KeyProfile, Scope } from "../../../types";
import { readNonNegativeInt, readPositiveInt, readString, resolveNamespace } from "../../../utils/request";
import { cleanMemoryWrite } from "../../../utils/sanitize";
import { formatDateLabel } from "../../../utils/time";
import { hasScope, textToolResult, toolError } from "../protocol";
import { JOURNAL_ACTIONS } from "../tools";

/** 今天是哪天：按 Dream 的时区，和日记、read_diary 用同一个日期。 */
export function journalToday(env: Env): string {
  return formatDateLabel(new Date(), readDreamTimeZoneFromEnv(env));
}

/** 补记的日期：没给就是今天；不能写到今天以后。 */
export function journalEntryDate(env: Env, value: unknown): string {
  const today = journalToday(env);
  const date = readString(value);
  if (!date) return today;
  if (!isJournalDate(date)) throw new JournalError("date must be YYYY-MM-DD");
  if (date > today) throw new JournalError(`date must not be later than today (${today})`);
  return date;
}

function pageResult(page: JournalPage, limit: number, terms: string[] = []): Record<string, unknown> {
  return textToolResult({
    data: page.rows.map((row) => {
      const preview = journalPreview(row.content, terms);
      return {
        id: row.id,
        entry_date: row.entry_date,
        created_at: row.created_at,
        content: preview.text,
        ...(preview.truncated ? { truncated: true } : {})
      };
    }),
    paging: { limit, has_more: page.hasMore, next_offset: page.nextOffset }
  });
}

function fullEntry(row: JournalEntryRow) {
  return { id: row.id, entry_date: row.entry_date, created_at: row.created_at, source: row.source, content: row.content };
}

async function callJournal(env: Env, namespace: string, action: string, args: Record<string, unknown>) {
  const db = env.DB;
  if (action === "write") {
    // Rough length check first (a code point is at most two UTF-16 units); the exact limit is checked after cleaning.
    const raw = readString(args.content);
    const content = raw && cleanMemoryWrite(raw, 2 * JOURNAL_CONTENT_MAX);
    if (!content) return toolError("content is required");
    const { entry, created } = await writeJournalEntry(db, {
      namespace,
      content,
      entryDate: journalEntryDate(env, args.date),
      source: "mcp",
      clientKey: readString(args.client_key)
    });
    return textToolResult({
      data: { id: entry.id, entry_date: entry.entry_date, created_at: entry.created_at, size: Array.from(entry.content).length, created }
    });
  }

  if (action === "list" || action === "search") {
    const limit = readPositiveInt(args.limit, 20, 100);
    const offset = readNonNegativeInt(args.offset ?? 0, 0, 1_000_000);
    const day = readString(args.date);
    const range = { from: readString(args.from) ?? day, to: readString(args.to) ?? day };
    if (action === "list") return pageResult(await listJournalEntries(db, { namespace, ...range, limit, offset }), limit);
    const query = readString(args.query);
    if (!query) return toolError("query is required");
    const page = await searchJournalEntries(db, { namespace, query, ...range, limit, offset });
    return pageResult(page, limit, journalQueryTerms(query));
  }

  const id = readString(args.id);
  if (!id) return toolError("id is required");
  if (action === "read") {
    const row = await getJournalEntry(db, { namespace, id });
    if (!row) return textToolResult({ data: null, note: `There is no journal entry with id "${id}".` });
    return textToolResult({ data: fullEntry(row) });
  }
  if (!(await deleteJournalEntry(db, { namespace, id }))) return toolError(`There is no journal entry with id "${id}".`);
  return textToolResult({ data: { id, deleted: true } });
}

export async function handleJournalTool(
  name: string,
  args: Record<string, unknown>,
  env: Env,
  profile: KeyProfile
): Promise<Record<string, unknown> | null> {
  if (name !== "journal") return null;
  const action = readString(args.action) ?? "";
  if (!JOURNAL_ACTIONS.includes(action)) return toolError(`action must be one of ${JOURNAL_ACTIONS.join(", ")}`);
  const scope: Scope = action === "write" || action === "delete" ? "memory:write" : "memory:read";
  if (!hasScope(profile, scope)) return toolError(`Missing ${scope} scope`);
  try {
    return await callJournal(env, resolveNamespace(profile, args.namespace), action, args);
  } catch (error) {
    return toolError(error instanceof Error ? error.message : "journal failed");
  }
}
