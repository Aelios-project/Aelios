// cmh-lite redaction rules port (claude-memory-daily/src/redaction).
// Used by perception_cache picker so passwords/keys never land in spontaneous recall.
// Workers have no process.env secret dump; env-value redaction is opt-in via argument.

const SECRET_PATTERNS: RegExp[] = [
  /sk-[a-zA-Z0-9\-]{20,}/g,
  /sk-ant-[a-zA-Z0-9\-]{20,}/g,
  /ghp_[a-zA-Z0-9]{36}/g,
  /gho_[a-zA-Z0-9]{36}/g,
  /glpat-[a-zA-Z0-9\-]{20}/g,
  /xox[baprs]-[a-zA-Z0-9\-]{10,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /-----BEGIN\s+(RSA\s+)?PRIVATE\s+KEY-----[\s\S]*?-----END/g,
  /eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}/g,
  /Bearer\s+[a-zA-Z0-9\-._~+/]+=*/gi,
  /password\s*[:=]\s*["'][^"']+["']/gi,
  /api[_-]?key\s*[:=]\s*["'][^"']+["']/gi,
  /secret\s*[:=]\s*["'][^"']+["']/gi,
  /token\s*[:=]\s*["'][a-zA-Z0-9\-._~+/]{8,}["']/gi
];

const ENV_VALUE_MIN_LENGTH = 8;

export function redactSecrets(text: string): string {
  let result = text;
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, "[REDACTED]");
  }
  return result;
}

// Memory writes only. redactSecrets above stays as it is for its existing callers (perception cache, message paths).
// Every rule has a left boundary so a credential prefix inside an ordinary word does not match, and each starts at
// most once per run of token characters, which keeps the scan linear.
const MEMORY_SECRET_PATTERNS = [
  // No /i, and the token needs a digit: "bearer token-based-authentication-flow." and the title-like
  // "Bearer Authentication-Flow-Overview" stay prose.
  /(?<![A-Za-z0-9])[Bb]earer\s+(?=[A-Za-z._~+/-]*[0-9])[A-Za-z0-9\-._~+/]{20,}=*/g,
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{22,}/g,
  /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{36,}/g,
  /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}/g
];

const PRIVATE_KEY_BEGIN_RE = /-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----/g;
const PRIVATE_KEY_END_RE = /-----END\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----/g;

// BEGIN … END without a lazy [\s\S]*? scan: once a BEGIN finds no END after it, no later BEGIN can, so stop there.
// Trade-off: a key cut off before its END line is not redacted (a lone BEGIN line is more often prose about keys).
function redactPrivateKeys(text: string): string {
  if (!text.includes("PRIVATE")) return text;
  let out = "";
  let cursor = 0;
  PRIVATE_KEY_BEGIN_RE.lastIndex = 0;
  for (let begin = PRIVATE_KEY_BEGIN_RE.exec(text); begin; begin = PRIVATE_KEY_BEGIN_RE.exec(text)) {
    PRIVATE_KEY_END_RE.lastIndex = begin.index + begin[0].length;
    if (!PRIVATE_KEY_END_RE.exec(text)) break;
    out += `${text.slice(cursor, begin.index)}[REDACTED]`;
    cursor = PRIVATE_KEY_END_RE.lastIndex;
    PRIVATE_KEY_BEGIN_RE.lastIndex = cursor;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

export function redactMemorySecrets(text: string): string {
  text = redactPrivateKeys(text);
  for (const pattern of MEMORY_SECRET_PATTERNS) text = text.replace(pattern, "[REDACTED]");
  return text;
}

export function redactEnvValues(
  text: string,
  env: Record<string, string | undefined>
): string {
  let result = text;
  for (const [key, value] of Object.entries(env)) {
    if (value && value.length >= ENV_VALUE_MIN_LENGTH) {
      const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      result = result.replace(new RegExp(escaped, "g"), `$${key}`);
    }
  }
  return result;
}

export function redactText(
  text: string,
  env: Record<string, string | undefined> = {}
): string {
  return redactEnvValues(redactSecrets(text), env);
}

export function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  });
}
