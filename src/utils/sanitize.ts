import type { OpenAIChatMessage } from "../types";
import { redactMemorySecrets } from "./redact";

const ENVELOPE_MARKER_RE = /\b(?:from|sender|sender_id|msg_id|message_id)\s*=/i;

function decodeBasicEntities(text: string): string {
  return text.replace(/&(?:lt|gt|amp|quot|#39);/g, (entity) => ({
    "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&#39;": "'"
  })[entity] || entity);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasCloseTag(text: string, tag: string): boolean {
  return new RegExp(`</${escapeRegExp(tag)}\\s*>`, "i").test(text);
}

/**
 * Transport wrappers (企微 / IM bridges). Keep the inner sentence; never
 * remember hashes or msg_id attributes. A bare `<message>` without sender
 * markers is left alone — that is ordinary prose or a code sample.
 */
function isTransportEnvelope(tag: string, attrs: string): boolean {
  const name = tag.toLowerCase();
  if (name.includes("wecom") || name.includes("wechat") || name.includes("weixin")) return true;
  return name.includes("message") && ENVELOPE_MARKER_RE.test(attrs);
}

/**
 * Client / harness instruction blocks. Inner text is not a user utterance
 * (recap templates, cwd reminders, hook payloads). `time_reminder` is a
 * summary delimiter and is only stripped when the tag is closed; the unclosed
 * `now|用户话题` form stays for sanitizeSummaryContent.
 */
function isInstructionBlock(tag: string): boolean {
  const name = tag.toLowerCase();
  if (name === "recap") return true;
  if (name.endsWith("-reminder") || name.endsWith("_reminder")) return true;
  return /^(system|local|command|agent|task|hook)[-_]/.test(name);
}

function isUnclosedInstructionWrapper(tag: string): boolean {
  const name = tag.toLowerCase();
  if (name === "time_reminder" || name === "time-reminder") return false;
  return isInstructionBlock(name);
}

// The tag passes below all start at "<"; text without one (most messages) is returned as is, which is what they
// would give. cleanMessageText runs over whole conversations on every recall, so skipping their scans matters.
function unwrapTransportEnvelopes(text: string): string {
  if (!text.includes("<")) return text;
  const closed = /<([a-zA-Z][\w:-]*)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi;
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(closed)) {
    const index = match.index ?? 0;
    if (!isTransportEnvelope(match[1], match[2])) continue;
    out += text.slice(cursor, index);
    out += decodeBasicEntities(match[3]).trim();
    cursor = index + match[0].length;
  }
  out += text.slice(cursor);

  const open = /<([a-zA-Z][\w:-]*)\b([^>]*?)>/gi;
  for (let match = open.exec(out); match; match = open.exec(out)) {
    if (match[0].endsWith("/>")) continue;
    if (!isTransportEnvelope(match[1], match[2])) continue;
    const after = out.slice(match.index + match[0].length);
    if (hasCloseTag(after, match[1])) continue;
    out = (out.slice(0, match.index) + decodeBasicEntities(after)).trim();
    break;
  }
  return out;
}

function stripInstructionBlocks(text: string): string {
  if (!text.includes("<")) return text;
  let out = text.replace(/<([a-zA-Z][\w:-]*)\b[^>]*\/>/gi, (full, tag) =>
    isInstructionBlock(tag) ? "" : full
  );
  out = out.replace(/<([a-zA-Z][\w:-]*)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (full, tag) =>
    isInstructionBlock(tag) ? "" : full
  );

  const open = /<([a-zA-Z][\w:-]*)\b[^>]*>/gi;
  for (let match = open.exec(out); match; match = open.exec(out)) {
    if (match[0].endsWith("/>")) continue;
    if (!isUnclosedInstructionWrapper(match[1])) continue;
    const after = out.slice(match.index + match[0].length);
    if (hasCloseTag(after, match[1])) continue;
    out = out.slice(0, match.index);
    break;
  }
  return out;
}

/** Channel/harness status lines. Not speech — the send itself is in the tool call. */
function isDeliveryReceipt(line: string): boolean {
  // Every receipt starts with 已; checking for it first spares collapsing the whitespace of every other line.
  if (!line.includes("已")) return false;
  const compact = line.replace(/\s+/g, "");
  return /^(已回(?:她|他|你|完)?|已回复|已发送|已送达)[。.!！]*$/u.test(compact);
}

/** Whole-utterance (or trailing) templates that clients inject without tags. */
function dropMachineProse(text: string): string {
  const stripped = text
    .replace(/(?:^|\n)user stepped away;?\s*returning\.\s*recap:[\s\S]*$/i, "")
    .replace(/(?:^|\n)recap:\s*<[\s\S]*$/i, "")
    .replace(/(?:^|\n)today:\s*\d{4}-\d{2}-\d{2}\b[\s\S]*current working directory[\s\S]*$/i, "")
    .trim();
  return stripped.split("\n").filter((line) => !isDeliveryReceipt(line.trim())).join("\n").trim();
}

/**
 * Keep the human sentence. Unwrap IM transport envelopes; drop client
 * recap / system-reminder / hook blocks and delivery receipts like 「已回她」.
 * Ordinary prose that happens to mention `<message>` or the word recap is
 * left untouched.
 */
export function cleanMessageText(input: string): string {
  let text = input.replace(/\r\n/g, "\n").trim();
  if (!text) return "";

  text = unwrapTransportEnvelopes(text);
  text = stripInstructionBlocks(text);

  const newline = text.indexOf("\n");
  if (newline > 0) {
    const header = text.slice(0, newline);
    if (/\b(?:from|sender|sender_id)\s*[:=]/i.test(header) &&
        /\b(?:msg_id|message_id)\s*[:=]/i.test(header)) {
      text = text.slice(newline + 1).trim();
    }
  }

  text = dropMachineProse(text);
  return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Extract plain text from OpenAI-style message content (string or text parts array).
 * inject.ts and blocks.ts implementations are equivalent; blocks.ts uses explicit casts
 * for the array branch — behavior is identical for valid OpenAIChatMessage content.
 */
export function contentToText(content: OpenAIChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (content == null) return "";
  return content
    .flatMap((part) => {
      if (!part || typeof part !== "object" || Array.isArray(part)) return [];
      const value = part as { type?: unknown; text?: unknown };
      return value.type === "text" && typeof value.text === "string" ? [value.text] : [];
    })
    .join("\n");
}

export function sanitizeMemoryContent(text: string): string {
  return cleanMessageText(text)
    .replace(/debug-test/gi, "")
    .replace(/记忆系统/g, "")
    .replace(/自动记忆测试口令/g, "口令")
    .replace(/测试口令/g, "口令")
    .replace(/标签为?[^，。；\s]+/g, "")
    .replace(/标签[:：]?[^，。；\s]+/g, "")
    .replace(/[，,；;：:]\s*([。.!！?？])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .replace(/^[，,；;：:\s]+|[，,；;：:\s]+$/g, "")
    .trim();
}

/** filter.ts superset: four summary-specific rules, then base sanitize. */
export function sanitizeSummaryContent(text: string): string {
  return sanitizeMemoryContent(
    text
      .replace(/<time_reminder>[^|。\n]*/gi, "")
      .replace(/对话摘要（\d+ 条消息）：?/g, "")
      .replace(/用户话题[:：]/g, "")
      .replace(/助手要点[:：]/g, "")
  );
}

// ---------------------------------------------------------------------------
// Memory gate. Memory text is never cut: forged system-tag openers are neutralized in place, hidden characters are
// dropped and long credentials redacted. Every regex here is linear in the input length.
// ---------------------------------------------------------------------------

// Known trade-off: this also drops ZWNJ (Persian, Indic scripts), LRM/RLM and bidi isolates (mixed Arabic/Hebrew text)
// and tag characters (subdivision flags such as England's fall back to a black flag). ZWJ stays so joined emoji keep
// their shape; a tag name split by a ZWJ is still caught by neutralizeMemoryTags.
const INVISIBLE_CHARS_RE = /[\u{E0000}-\u{E007F}\uFEFF\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u061C\u00AD]/gu;

export function stripInvisibleMarkers(text: string): string {
  return text.replace(INVISIBLE_CHARS_RE, "");
}

// Zero-width and format characters a tag name may hide behind (ZWJ and ZWNJ included). The BMP class and the
// surrogate pair for tag characters never overlap, so the repetitions below cannot backtrack exponentially.
const HIDDEN = String.raw`(?:[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|\uDB40[\uDC00-\uDC7F])*`;
// Between "<", "/" and the name: whitespace, the same hidden characters, and C0 control characters.
const GAP = String.raw`(?:[\s\u0000-\u0008\u000E-\u001F\u007F\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069]|\uDB40[\uDC00-\uDC7F])*`;
const spelled = (word: string) => word.split("").join(HIDDEN);
const WORD_TAIL = String.raw`(?:${HIDDEN}[\w-])*`;
const WORD_RUN = String.raw`(?:${HIDDEN}[\w-])+`;
// Names the recall wrapper already treats as forged: system, system-…/system_…, …-reminder/…_reminder, hook-…/hook_….
const FORGED_TAG_NAME = [
  `${spelled("system")}(?:${HIDDEN}[-_]${WORD_TAIL})?`,
  String.raw`[\w-]${WORD_TAIL}${HIDDEN}[-_]${HIDDEN}${spelled("reminder")}`,
  `${spelled("hook")}${HIDDEN}[-_]${WORD_RUN}`
].join("|");
// Only the "<" is matched; the lookahead needs no closing ">" (lone, paired, nested and attribute-carrying tags alike).
// The name counts when the next character is not a name character ([\w-]), so `<system"`, `<system=x>`,
// `<system<system>` and `<system\0>` are caught while `<systemd>` or `<systemic>` are other names.
const FORGED_TAG_OPEN_RE = new RegExp(String.raw`<(?=${GAP}(?:\/${GAP})?(?:${FORGED_TAG_NAME})(?!${HIDDEN}[\w-]))`, "gi");

/** "<system" → "‹system": the text stays word for word but no longer reads as a live tag. Idempotent. */
export function neutralizeMemoryTags(text: string): string {
  return text.includes("<") ? text.replace(FORGED_TAG_OPEN_RE, "‹") : text;
}

/** Same as neutralizeMemoryTags for every string (and key) inside a JSON-like tool result. */
export function neutralizeMemoryTagsDeep<T>(value: T): T {
  if (typeof value === "string") return neutralizeMemoryTags(value) as T;
  if (Array.isArray(value)) return value.map((item) => neutralizeMemoryTagsDeep(item)) as T;
  if (value && typeof value === "object" && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    const out: Record<string, unknown> = {};
    // defineProperty, not assignment: a "__proto__" key stays an own data property instead of replacing the prototype.
    for (const [key, item] of Object.entries(value)) {
      Object.defineProperty(out, neutralizeMemoryTags(key), {
        value: neutralizeMemoryTagsDeep(item), enumerable: true, writable: true, configurable: true
      });
    }
    return out as T;
  }
  return value;
}

/** Anything longer is refused before a regex runs. Past D1's 2,000,000-byte row limit, so nothing storable is refused. */
export const MEMORY_WRITE_ROUGH_MAX = 2_000_000;

export class MemoryWriteTooLongError extends Error {}

/** Model-written memory text: hidden characters out, forged tags neutralized, long credentials redacted. */
export function cleanMemoryWrite(text: string, roughMax = MEMORY_WRITE_ROUGH_MAX): string {
  if (text.length > roughMax) throw new MemoryWriteTooLongError(`Content is too long (${text.length} UTF-16 units).`);
  return redactMemorySecrets(neutralizeMemoryTags(stripInvisibleMarkers(text))).trim();
}

/** Short model-written fields (names, keys, tags, aliases): hidden characters out and forged tags neutralized. */
export function cleanMemoryField(text: string): string {
  return neutralizeMemoryTags(stripInvisibleMarkers(text)).trim();
}
