// One structured log line per failed upstream call, so a refused request can be explained later from Workers Logs.
// It carries what the upstream said about the failure (status, code, short message, its request id) and where the
// request came into Cloudflare. Never tokens, cookies, headers that carry credentials, account ids, emails, the
// caller's messages, or the upstream body: the message is redacted, collapsed and cut to MESSAGE_LIMIT characters,
// because an upstream can quote part of the request back (a field value, a snippet of input).
import { redactSecrets } from "./redact";

/** Upstream messages are cut to this many characters before they are logged. */
export const MESSAGE_LIMIT = 160;
const PARAM_LIMIT = 80;
const ID_LIMIT = 100;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** Where the request entered Cloudflare, from `request.cf`. Absent for background jobs and in tests. */
export interface RequestOrigin { colo?: string; country?: string }
export function requestOrigin(request: Request | undefined): RequestOrigin {
  const cf = (request as { cf?: Record<string, unknown> } | undefined)?.cf;
  const out: RequestOrigin = {};
  if (typeof cf?.colo === "string" && cf.colo) out.colo = cf.colo.slice(0, 8);
  if (typeof cf?.country === "string" && cf.country) out.country = cf.country.slice(0, 4);
  return out;
}

export interface UpstreamFailure {
  provider: string;
  model: string;
  /** response: a non-OK answer; stream: a failure before the first content event; auth: no usable sign-in; network: fetch threw. */
  stage: "response" | "stream" | "auth" | "network";
  status?: number;
  code?: string | null;
  type?: string | null;
  param?: string | null;
  message?: string | null;
  request_id?: string | null;
  cf_ray?: string | null;
  aig_log_id?: string | null;
  /** The learning round on the ChatGPT route (0 = first try). */
  round?: number;
  /** HTTP sends in the round that failed (2 when a 401 was retried after a forced token refresh). */
  sends?: number;
  origin?: RequestOrigin;
}

/** A short, secret-free form of an upstream message. A 401's wording can echo the credential, so it is dropped. */
export function safeUpstreamMessage(message: string | null | undefined, status?: number): string | undefined {
  if (!message || status === 401) return undefined;
  const text = redactSecrets(message).replace(EMAIL_RE, "[email]").replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT)}…` : text;
}

const clip = (value: string | null | undefined, limit: number) => value ? value.slice(0, limit) : undefined;

/** The upstream's own request ids: what to quote when asking the provider what happened. */
export function upstreamIds(headers: Headers): Pick<UpstreamFailure, "request_id" | "cf_ray" | "aig_log_id"> {
  return {
    request_id: headers.get("x-request-id") || headers.get("request-id") || headers.get("x-goog-request-id"),
    cf_ray: headers.get("cf-ray"), aig_log_id: headers.get("cf-aig-log-id")
  };
}

export function logUpstreamFailure(failure: UpstreamFailure): void {
  const line: Record<string, unknown> = {
    provider: failure.provider, model: clip(failure.model, ID_LIMIT), stage: failure.stage, status: failure.status,
    code: clip(failure.code, ID_LIMIT), type: clip(failure.type, ID_LIMIT), param: clip(failure.param, PARAM_LIMIT),
    message: safeUpstreamMessage(failure.message, failure.status),
    request_id: clip(failure.request_id, ID_LIMIT), cf_ray: clip(failure.cf_ray, ID_LIMIT), aig_log_id: clip(failure.aig_log_id, ID_LIMIT),
    round: failure.round, sends: failure.sends, colo: failure.origin?.colo, country: failure.origin?.country
  };
  for (const key of Object.keys(line)) if (line[key] === undefined || line[key] === null || line[key] === "") delete line[key];
  console.warn("upstream call failed", line);
}

/**
 * The error fields of a non-OK answer in any of the shapes the providers use (OpenAI `{error:{code,type,param,message}}`,
 * Anthropic `{type:"error", error:{type,message}}`, Google `{error:{code,status,message}}`, Cloudflare `{errors:[…]}`,
 * or a bare text). Reads a
 * clone, so the caller still gets the body untouched.
 */
export async function readUpstreamError(response: Response): Promise<Pick<UpstreamFailure, "code" | "type" | "param" | "message">> {
  const text = await response.clone().text().catch(() => "");
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  const root = Array.isArray(parsed) ? parsed[0] : parsed;
  const body = root && typeof root === "object" ? root as Record<string, unknown> : null;
  // Cloudflare's own API answers `{errors:[{code,message}]}`.
  const listed = Array.isArray(body?.errors) ? body.errors[0] : null;
  const errorish = body?.error && typeof body.error === "object" ? body.error : listed;
  const error = errorish && typeof errorish === "object" ? errorish as Record<string, unknown> : null;
  const str = (value: unknown) => typeof value === "string" ? value : typeof value === "number" ? String(value) : null;
  return {
    code: str(error?.code) ?? str(body?.code),
    type: str(error?.type) ?? str(error?.status),
    param: str(error?.param),
    message: str(error?.message) ?? str(body?.detail) ?? str(body?.error) ?? (body ? null : text.slice(0, MESSAGE_LIMIT * 2))
  };
}
