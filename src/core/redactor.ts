// Secret redaction. Pure functions, no I/O. See SPEC 5.3.
//
// Heuristics only: custom secret formats will be missed. Every string that
// reaches disk (diffs, assistant messages, test output, goal, agent text)
// must pass through redact() first, and truncation must happen AFTER redaction.

export const REDACTED = "[REDACTED]";

export interface RedactResult {
  text: string;
  count: number;
}

export interface TruncateResult extends RedactResult {
  truncated: boolean;
}

// ---- Token shapes -------------------------------------------------------

// Order matters: multi-line / more specific shapes first.
const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
// A block whose END marker was already cut off (e.g. a pre-truncated diff).
const PRIVATE_KEY_UNTERMINATED = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g;

const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi;

const SIMPLE_SHAPES: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,}/g, // OpenAI / Anthropic style
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // ghp_ gho_ ghs_ (+ ghu_ ghr_)
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+/g, // JWT
];

const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;

// ---- Key-value assignments ---------------------------------------------

// key  (sep)  value, where value is quoted, or an optional auth scheme + bare token.
// Separator whitespace is [ \t] so a bare `password:` never swallows the next line.
const KEY_VALUE =
  /([A-Za-z0-9_.-]*(?:api[_-]?key|secret|token|password|passwd|authorization)["']?[ \t]*[:=][ \t]*)("[^"\n]*"|'[^'\n]*'|(?:(?:Bearer|Basic|Token)[ \t]+)?[^\s"',;]+)/gi;

// ---- High-entropy fallback ---------------------------------------------

export const ENTROPY_THRESHOLD = 4.0;
export const ENTROPY_MIN_LENGTH = 32;

// A value position: right after `:` or `=` (and optional opening quote).
const ENTROPY_VALUE = /([:=][ \t]*["']?)([A-Za-z0-9+/_-]{32,}={0,2})/g;

/** Shannon entropy in bits per character. */
export function shannonEntropy(s: string): number {
  if (s.length === 0) return 0;
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of freq.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function looksLikeSecret(s: string): boolean {
  // Must mix letters and digits: filters long identifiers and plain words.
  return (
    s.length >= ENTROPY_MIN_LENGTH &&
    /[A-Za-z]/.test(s) &&
    /\d/.test(s) &&
    shannonEntropy(s) >= ENTROPY_THRESHOLD
  );
}

// ---- Public API ---------------------------------------------------------

export function redact(input: string): RedactResult {
  let count = 0;
  const bump = (replacement: string) => () => {
    count++;
    return replacement;
  };

  let text = input;

  text = text.replace(PRIVATE_KEY_BLOCK, bump(REDACTED));
  text = text.replace(PRIVATE_KEY_UNTERMINATED, bump(REDACTED));
  text = text.replace(URL_CREDENTIALS, (_m, scheme: string) => {
    count++;
    return `${scheme}${REDACTED}@`;
  });
  for (const re of SIMPLE_SHAPES) text = text.replace(re, bump(REDACTED));
  text = text.replace(BEARER, (_m, prefix: string) => {
    count++;
    return `${prefix}${REDACTED}`;
  });

  text = text.replace(KEY_VALUE, (m, key: string, value: string) => {
    // Already redacted by an earlier rule: do not double count.
    if (value.endsWith(REDACTED) || value.endsWith(`${REDACTED}"`) || value.endsWith(`${REDACTED}'`)) {
      return m;
    }
    count++;
    return `${key}${REDACTED}`;
  });

  text = text.replace(ENTROPY_VALUE, (m, prefix: string, value: string) => {
    if (!looksLikeSecret(value)) return m;
    count++;
    return `${prefix}${REDACTED}`;
  });

  return { text, count };
}

/**
 * Redact first, then truncate, so a cut can never leave a partial,
 * unmatched fragment of a secret. Keeps the head ("start") or tail ("end").
 */
export function redactAndTruncate(
  input: string,
  maxChars: number,
  keep: "start" | "end" = "start",
): TruncateResult {
  const { text, count } = redact(input);
  if (maxChars < 0 || text.length <= maxChars) {
    return { text, count, truncated: false };
  }
  const cut = keep === "start" ? text.slice(0, maxChars) : text.slice(text.length - maxChars);
  return { text: maxChars === 0 ? "" : cut, count, truncated: true };
}

// ---- Sensitive files ----------------------------------------------------

/** `.env*`, `*.pem`, `*.key`, `id_rsa*`, `credentials*` (matched on basename, case-insensitive). */
export function isSensitivePath(path: string): boolean {
  const base = (path.split(/[\\/]/).pop() ?? "").toLowerCase();
  return (
    base.startsWith(".env") ||
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base.startsWith("id_rsa") ||
    base.startsWith("credentials")
  );
}
