/**
 * Sanitization. Every string that may reach a log line, the database, the UI, a CSV export or an
 * email passes through sanitizeText. Raw response bodies and unfiltered error objects never do.
 */

const secretValues = new Set<string>();

/** Registers a resolved secret value so it is masked if it ever appears in text. */
export function registerSecret(value: string | undefined): void {
  if (value && value.length >= 4) secretValues.add(value);
}

export function clearRegisteredSecrets(): void {
  secretValues.clear();
}

const MAX_LEN = 300;

export function sanitizeText(input: unknown, maxLen = MAX_LEN): string {
  return scrub(input, maxLen, false);
}

/** Like sanitizeText but keeps line breaks and tabs, for multi-line evidence such as a response excerpt. */
export function sanitizeBlock(input: unknown, maxLen: number): string {
  return scrub(input, maxLen, true);
}

function scrub(input: unknown, maxLen: number, keepLines: boolean): string {
  if (input == null) return '';
  let s = String(input);
  for (const v of secretValues) {
    if (s.includes(v)) s = s.split(v).join('[redacted]');
  }
  s = s
    // strip query strings and fragments from URLs
    .replace(/(https?:\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/gi, '$1?[redacted]')
    // credentials embedded in URLs
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[redacted]@')
    // authorization schemes
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    // key=value pairs that look secret
    .replace(/\b(token|access_token|client_secret|password|secret|api[_-]?key|apikey)\b(["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi, '$1$2[redacted]')
    // token-shaped values wherever they appear: prefixed API keys, JWTs, long hex keys
    .replace(/\b(?:tok|sk|pk|rk|key|ghp|gho|ghs|glpat|xox[abpr])[_-][A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '[redacted]')
    .replace(/\b[a-f0-9]{32,}\b/gi, '[redacted]')
    // email addresses (response data may contain personal data)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    // control characters
    .replace(keepLines ? /[\u0000-\u0008\u000b-\u001f\u007f]+/g : /[\u0000-\u001f\u007f]+/g, ' ');
  if (s.length > maxLen) s = s.slice(0, maxLen) + '…';
  return s;
}

/** URL without query string, fragment or userinfo, safe for display and storage. */
export function displayUrl(u: URL | string): string {
  const url = typeof u === 'string' ? new URL(u) : u;
  return `${url.protocol}//${url.host}${url.pathname}`;
}

/** Only a code-like identifier survives from an unknown error object. */
export function errorCode(err: unknown): string {
  const e = err as { code?: unknown; name?: unknown } | null;
  const code = typeof e?.code === 'string' ? e.code : typeof e?.name === 'string' ? e.name : 'ERROR';
  return /^[A-Za-z0-9_.-]{1,60}$/.test(code) ? code : 'ERROR';
}

/** Restricts values like GraphQL error codes to a safe enum-like form. */
export function safeToken(v: unknown): string | null {
  return typeof v === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(v) ? v : null;
}

/** Protects CSV consumers from formula injection and quotes values. */
export function csvCell(v: unknown): string {
  if (v == null) return '';
  let s = sanitizeText(v, 1000);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
