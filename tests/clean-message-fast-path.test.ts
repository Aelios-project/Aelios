import { strict as assert } from "node:assert";
import { test } from "node:test";
import { cleanMessageText } from "../src/utils/sanitize";

// cleanMessageText now skips its tag passes for text without "<" and its receipt check for lines without 已. The
// reference below is the previous code, verbatim (src/utils/sanitize.ts before the change, cleanMessageText renamed).
// ---- previous code ----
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

function unwrapTransportEnvelopes(text: string): string {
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
function previousCleanMessageText(input: string): string {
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
// ---- end of previous code ----

let seed = 5;
const rand = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
const pieces = ["你好", "今天", "已回", "已回她", "已发送", "已送达。", "已经", " ", "  ", "\t", "\n", "\r\n", "\n\n\n", "。", "！",
  "<system-reminder>", "</system-reminder>", "<recap>", "</recap>", "<b>", "</b>", "<br/>", "<hook_x/>", "<time_reminder>", "</time_reminder>",
  "<wecom from=a msg_id=1>", "</wecom>", "<message sender=x message_id=2>", "</message>", "<message>", "&lt;", "&gt;", "&amp;", "&#39;",
  "recap:", "user stepped away; returning. recap: ", "today: 2026-12-20 current working directory /x", "from=bob msg_id=9", "<", ">", "已"];

test("cleanMessageText gives the previous result on plain, tagged, enveloped and receipt-bearing text", () => {
  const cases = ["", "   ", "已回", "已 回 她", "  已回她。  ", "我已经回了", "a < b", "x\n已发送\ny", "<recap>x</recap>已回",
    "<wecom from=a msg_id=1>&lt;hi&gt;</wecom>", "from=a msg_id=1\n正文", "正文\n\n\n\n尾", "行尾空格  \n下一行"];
  for (let n = 0; n < 5000; n++) cases.push(Array.from({ length: 1 + rand(30) }, () => pieces[rand(pieces.length)]).join(""));
  for (const text of cases) assert.equal(cleanMessageText(text), previousCleanMessageText(text), JSON.stringify(text));
});
