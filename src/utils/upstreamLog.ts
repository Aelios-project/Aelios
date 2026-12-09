// One structured log line per failed upstream call, so a refused request can be explained later from Workers Logs.
//
// What the line may carry:
// - status, the provider and model, where the request came into Cloudflare (`request.cf` colo/country), the
//   upstream's request ids, and the attempt (round / sends);
// - the upstream's `code`, `type` and `param` only when each is a short identifier (letters, digits, `_.:@-[]/`, at
//   most 80 characters) with nothing in it that looks like a key or an id; anything else is logged as "[unrecognized]";
// - never the upstream's free-text message. No provider promises a fixed wording (OpenAI's rate-limit sentence names
//   the organization and project, and a relay can send any text under any code), so the log carries only
//   `message_hint`, one word from a fixed list saying what kind of failure the text describes, and `message_chars`.
// Never tokens, cookies, credential headers, account ids, emails, the caller's messages, or the upstream body.
// Logging never changes or breaks the response: the body is read from a clone, at most READ_LIMIT bytes, with a
// deadline, and every step is guarded. The read runs alongside the answer going back, never in front of it, when the
// caller has `waitUntil`; without it (some background jobs) a failed call waits for it, at most READ_TIMEOUT_MS.
import { redactSecrets } from "./redact";

/** At most this much of a failed answer's body is read for the log. */
export const READ_LIMIT = 4096;
/** And for at most this long. */
export const READ_TIMEOUT_MS = 1000;
const FIELD_LIMIT = 80;

/**
 * One piece of a run looks like a generated id or key, not a word: very long, long hex with a digit (account ids,
 * hashes), or a mix of digits and both cases (base62 tokens). Codes such as `chatpass_v2_scope_not_authorized` and
 * model names such as `claude-3-7-sonnet-20250219-thinking-high` are made of short or lower-case pieces and stay.
 */
function opaquePiece(piece: string): boolean {
  if (piece.length >= 24) return true;
  if (piece.length >= 16 && /^[0-9a-f]+$/i.test(piece) && /\d/.test(piece)) return true;
  return piece.length >= 12 && /\d/.test(piece) && /[a-z]/.test(piece) && /[A-Z]/.test(piece);
}
const opaqueRun = (run: string) => run.split(/[_.-]/).some(opaquePiece) ? "[id]" : run;

/** Credential and account-id formats the shared redaction list does not cover. */
const CREDENTIAL_PATTERNS: [RegExp, string][] = [
  [/\bsk-[A-Za-z0-9_-]{16,}/g, "[REDACTED]"],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, "[REDACTED]"],
  [/\bcf[a-z]{1,4}_[A-Za-z0-9_-]{16,}/g, "[REDACTED]"],
  [/\brt_[A-Za-z0-9_.-]{16,}/g, "[REDACTED]"],
  [/\b(?:set-)?cookie\s*:[^\r\n]*/gi, "cookie: [REDACTED]"],
  [/\b__(?:Secure-|Host-)?[\w-]+=[^;\s]+/g, "[REDACTED]"],
  [/\b(access_token|refresh_token|id_token|token|api[_-]?key|secret|password|session)\s*[:=]\s*["']?[^\s"'&,;]{6,}["']?/gi, "$1=[REDACTED]"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"],
  [/\/accounts\/[^/\s?"']+/gi, "/accounts/[id]"],
  // OpenAI organization and project ids, as its rate-limit sentence names them.
  [/\borg-[A-Za-z0-9]{8,}/g, "[id]"],
  [/\bproj_[A-Za-z0-9]{8,}/g, "[id]"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[id]"]
];

/**
 * Secrets and ids out of a piece of upstream text. Redaction runs on the whole text, before anything is cut.
 * `opaque: false` keeps generated-looking strings (for the upstream's own request ids, which are meant to be quoted).
 */
export function scrubForLog(text: string, options: { opaque?: boolean } = {}): string {
  let out = redactSecrets(text);
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) out = out.replace(pattern, replacement);
  if (options.opaque !== false) out = out.replace(/[A-Za-z0-9_.-]{12,}/g, opaqueRun);
  return out;
}

const IDENTIFIER_RE = /^[A-Za-z0-9_.:@\-[\]/]+$/;
/** A short identifier as it came, or "[unrecognized]" for anything that could be prose, a key or an id. */
export function identifierForLog(value: unknown): string | undefined {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!text) return undefined;
  if (text.length > FIELD_LIMIT || !IDENTIFIER_RE.test(text) || scrubForLog(text) !== text) return "[unrecognized]";
  return text;
}

/**
 * A request id the upstream put in a header. It is the provider's own opaque id, meant to be quoted back to it, so
 * only the credential and account-id patterns apply, not the generated-string rule.
 */
export function headerIdForLog(value: string | null | undefined): string | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  return text.length <= 100 && IDENTIFIER_RE.test(text) && scrubForLog(text, { opaque: false }) === text ? text : "[unrecognized]";
}

/** What kind of failure a message describes, as one word from a fixed list; never any of its text. */
export function messageHint(text: string): string {
  if (/countr|region|territor|location|geograph/i.test(text)) return "region";
  if (/cloudflare|attention required|just a moment|cf-chl|captcha|access denied|blocked/i.test(text)) return "blocked_page";
  if (/rate.?limit|too many requests/i.test(text)) return "rate_limit";
  if (/quota|usage limit|billing|insufficient|credit/i.test(text)) return "quota";
  if (/overload|unavailable|try again|time(?:d)? ?out|busy|capacity/i.test(text)) return "unavailable";
  if (/abort|network|fetch failed|connect|socket|dns|reset/i.test(text)) return "network";
  if (/unauthori[sz]ed|forbidden|permission|credential|api.?key|token|scope|sign.?in|login/i.test(text)) return "auth";
  if (/model/i.test(text)) return "model";
  if (/invalid|unsupported|not supported|must be|required|too long|context|exceed|parameter/i.test(text)) return "invalid_request";
  if (/^\s*</.test(text)) return "html";
  return "other";
}

/** Where the request entered Cloudflare, from `request.cf`. Absent for background jobs and in tests. */
export interface RequestOrigin { colo?: string; country?: string }
export function requestOrigin(request: Request | undefined): RequestOrigin {
  try {
    const cf = (request as { cf?: Record<string, unknown> } | undefined)?.cf;
    const out: RequestOrigin = {};
    const colo = identifierForLog(cf?.colo);
    const country = identifierForLog(cf?.country);
    if (colo && colo.length <= 8) out.colo = colo;
    if (country && country.length <= 4) out.country = country;
    return out;
  } catch { return {}; }
}

export interface UpstreamFailure {
  provider: string;
  model: string;
  /**
   * response: a non-OK answer; stream: a failure before the first content event; auth: no usable sign-in;
   * network: the call could not be made or timed out; internal: something else in Aelios failed on the way.
   */
  stage: "response" | "stream" | "auth" | "network" | "internal";
  status?: number;
  code?: unknown;
  type?: unknown;
  param?: unknown;
  /** The upstream's (or the error's) text. Never logged itself: only its kind and length. */
  message?: string | null;
  /** The failed answer's full size when only its head was read. */
  body_bytes?: number;
  request_id?: string | null;
  cf_ray?: string | null;
  aig_log_id?: string | null;
  /** The learning round on the ChatGPT route (0 = first try). */
  round?: number;
  /** HTTP sends in the round that failed (2 when a 401 was retried after a forced token refresh). */
  sends?: number;
  origin?: RequestOrigin;
}

/** The message as the log may carry it: only its kind and length. */
function messageFields(message: string | null | undefined): Record<string, unknown> {
  return message ? { message_hint: messageHint(message), message_chars: message.length } : {};
}

/** Writes the line. Never throws. */
export function logUpstreamFailure(failure: UpstreamFailure): void {
  try {
    const code = identifierForLog(failure.code);
    const line: Record<string, unknown> = {
      provider: identifierForLog(failure.provider), model: identifierForLog(failure.model), stage: failure.stage,
      status: failure.status, code, type: identifierForLog(failure.type), param: identifierForLog(failure.param),
      ...messageFields(failure.message), body_bytes: failure.body_bytes,
      request_id: headerIdForLog(failure.request_id), cf_ray: headerIdForLog(failure.cf_ray),
      aig_log_id: headerIdForLog(failure.aig_log_id),
      round: failure.round, sends: failure.sends, colo: failure.origin?.colo, country: failure.origin?.country
    };
    for (const key of Object.keys(line)) if (line[key] === undefined || line[key] === null || line[key] === "") delete line[key];
    console.warn("upstream call failed", line);
  } catch { /* a log line is never worth a failed request */ }
}

/** The upstream's own request ids: what to quote when asking the provider what happened. */
export function upstreamIds(headers: Headers): Pick<UpstreamFailure, "request_id" | "cf_ray" | "aig_log_id"> {
  return {
    request_id: headers.get("x-request-id") || headers.get("request-id") || headers.get("x-goog-request-id"),
    cf_ray: headers.get("cf-ray"), aig_log_id: headers.get("cf-aig-log-id")
  };
}

/** The first READ_LIMIT bytes of a body, giving up after READ_TIMEOUT_MS, and whether there was more. Never throws. */
async function readHead(body: ReadableStream<Uint8Array> | null): Promise<{ text: string; truncated: boolean }> {
  if (!body) return { text: "", truncated: false };
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    reader = body.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    const deadline = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), READ_TIMEOUT_MS); });
    while (size < READ_LIMIT) {
      const next = await Promise.race([reader.read(), deadline]);
      if (!next || next.done) break;
      parts.push(next.value);
      size += next.value.byteLength;
    }
    const all = new Uint8Array(Math.min(size, READ_LIMIT));
    let offset = 0;
    for (const part of parts) {
      const piece = part.subarray(0, all.length - offset);
      all.set(piece, offset);
      offset += piece.length;
      if (offset >= all.length) break;
    }
    return { text: new TextDecoder().decode(all), truncated: size >= READ_LIMIT };
  } catch { return { text: "", truncated: false }; }
  finally {
    if (timer) clearTimeout(timer);
    reader?.cancel().catch(() => undefined);
  }
}

/**
 * The error fields of a failed answer in any of the shapes the providers use (OpenAI `{error:{code,type,param,message}}`,
 * Anthropic `{type:"error", error:{type,message}}`, Google `{error:{code,status,message}}`, Cloudflare `{errors:[…]}`,
 * or bare text), from the first READ_LIMIT bytes of `body`. A JSON body longer than that cannot be parsed, so its
 * fields are picked out of the head where they are whole; `declaredBytes` (Content-Length) is then reported as the
 * true size. Never throws.
 */
export async function readUpstreamError(body: ReadableStream<Uint8Array> | null, declaredBytes?: number | null):
    Promise<Pick<UpstreamFailure, "code" | "type" | "param" | "message" | "body_bytes">> {
  const { text, truncated } = await readHead(body);
  const size = truncated && declaredBytes && declaredBytes > 0 ? { body_bytes: declaredBytes } : {};
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  if (truncated && parsed === null && /^\s*[[{]/.test(text)) {
    const field = (name: string) => {
      const match = new RegExp(`"${name}"\\s*:\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|(-?\\d{1,10}))`).exec(text);
      return match ? match[1] ?? match[2] ?? null : null;
    };
    return { code: field("code"), type: field("type") ?? field("status"), param: field("param"), message: field("message"), ...size };
  }
  const root = Array.isArray(parsed) ? parsed[0] : parsed;
  const record = root && typeof root === "object" ? root as Record<string, unknown> : null;
  const listed = Array.isArray(record?.errors) ? record.errors[0] : null;
  const errorish = record?.error && typeof record.error === "object" ? record.error : listed;
  const error = errorish && typeof errorish === "object" ? errorish as Record<string, unknown> : null;
  const str = (value: unknown) => typeof value === "string" ? value : typeof value === "number" ? String(value) : null;
  return {
    code: str(error?.code) ?? str(record?.code),
    type: str(error?.type) ?? str(error?.status),
    param: str(error?.param),
    message: str(error?.message) ?? str(record?.detail) ?? str(record?.error) ?? (record ? null : text), ...size
  };
}

/**
 * Logs a non-OK answer without touching it: the body is read from a clone, bounded, and the caller's response is
 * returned exactly as it came. With `waitUntil` the read runs alongside the answer going back and does not hold it;
 * without it, it is awaited, bounded by READ_LIMIT and READ_TIMEOUT_MS. Never throws, whatever state the body is in.
 */
export async function logFailedResponse(response: Response, base: Omit<UpstreamFailure, "status" | "stage">,
    waitUntil?: (promise: Promise<unknown>) => void): Promise<void> {
  try {
    if (response.ok) return;
    let copy: Response | null = null;
    try { copy = response.bodyUsed ? null : response.clone(); } catch { copy = null; }
    const ids = upstreamIds(response.headers);
    const provider = response.headers.get("cf-aig-provider") || base.provider;
    const status = response.status;
    const declared = Number(response.headers.get("content-length")) || null;
    const work = (async () => {
      const fields = copy ? await readUpstreamError(copy.body, declared) : {};
      logUpstreamFailure({ ...base, provider, stage: "response", status, ...fields, ...ids });
    })().catch(() => undefined);
    if (waitUntil) {
      try { waitUntil(work); return; } catch { /* fall through and wait here */ }
    }
    await work;
  } catch { /* never worth a failed request */ }
}
