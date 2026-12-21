import type http from 'node:http';
import { displayUrl, sanitizeBlock, sanitizeText } from '../util/sanitize.js';
import type { HttpResponse, NetEvidence, Timings } from './http.js';

/**
 * Evidence kept with a failed or slow check so that operators can see the real error without
 * reproducing it: what was sent (names only), how long each phase took, and what came back.
 *
 * Nothing here may carry a credential. Request header and parameter values are never stored.
 * Response headers that can carry session or credential material are redacted. The body
 * excerpt is limited to EXCERPT_BYTES, JSON fields with sensitive names are masked, and the
 * result passes the same sanitizer as every other stored string (tokens, emails, secrets).
 */
export interface Diagnostics {
  v: 1;
  stage: 'request' | 'token-endpoint' | 'pre-flight';
  request: { method: string; url: string; params: string[]; headers: string[]; auth: string | null; bodyBytes: number };
  timings: Timings;
  remote?: string;
  errno?: string;
  tlsProtocol?: string;
  cert?: { subject?: string; issuer?: string; validTo?: string };
  response?: {
    status: number;
    statusText?: string;
    headers: [string, string][];
    contentType?: string;
    bytes: number;
    format: 'json' | 'text' | 'html' | 'binary' | 'empty' | 'omitted';
    excerpt?: string;
    truncated: boolean;
  };
}

export const EXCERPT_BYTES = 2048;
const MAX_HEADERS = 30;
const SENSITIVE_HEADER = /^(set-cookie|cookie|authorization|proxy-authorization|x-amz-security-token)$|token|secret|session|api-?key|signature|credential/i;
const SENSITIVE_KEY = /pass(word)?|secret|token|api[-_]?key|auth|cookie|session|credential|private|ssn|cost[-_ ]?cent(er|re)|card|iban|signature/i;

export interface RequestShape {
  method: string;
  url: URL;
  headerNames: string[];
  auth: string | null;
  bodyBytes: number;
}

export function requestShape(r: RequestShape): Diagnostics['request'] {
  return {
    method: r.method,
    url: displayUrl(r.url),
    params: [...new Set([...r.url.searchParams.keys()])].slice(0, 30).map((k) => sanitizeText(k, 60)),
    headers: r.headerNames.filter((h) => !/^(authorization|cookie)$/i.test(h)).slice(0, 30).map((h) => sanitizeText(h, 60)),
    auth: r.auth,
    bodyBytes: r.bodyBytes,
  };
}

/** Builds the stored evidence. `includeBody` is false for slow-but-valid responses, whose body is business data. */
export function buildDiagnostics(opts: {
  request: Diagnostics['request'];
  stage?: Diagnostics['stage'];
  net?: NetEvidence;
  response?: HttpResponse;
  includeBody: boolean;
}): Diagnostics {
  const net = opts.response?.net ?? opts.net;
  const d: Diagnostics = {
    v: 1,
    stage: opts.stage ?? 'request',
    request: opts.request,
    timings: net?.timings ?? { totalMs: opts.response?.durationMs ?? 0 },
  };
  if (net?.remote) d.remote = net.remote;
  if (net?.errno) d.errno = net.errno;
  if (net?.tlsProtocol) d.tlsProtocol = net.tlsProtocol;
  if (net?.cert) d.cert = { subject: sanitizeText(net.cert.subject, 120) || undefined, issuer: sanitizeText(net.cert.issuer, 120) || undefined, validTo: net.cert.validTo };
  const res = opts.response;
  if (res) {
    const contentType = typeof res.headers['content-type'] === 'string' ? res.headers['content-type'] : undefined;
    const body = opts.includeBody ? excerpt(res.body, contentType) : { format: 'omitted' as const, truncated: false };
    d.response = {
      status: res.status,
      statusText: res.statusText ? sanitizeText(res.statusText, 80) : undefined,
      headers: safeHeaders(res.headers),
      contentType: contentType ? sanitizeText(contentType, 100) : undefined,
      bytes: res.body.length,
      ...body,
    };
  }
  return d;
}

export function safeHeaders(h: http.IncomingHttpHeaders): [string, string][] {
  const out: [string, string][] = [];
  for (const [k, v] of Object.entries(h)) {
    if (v == null || out.length >= MAX_HEADERS) continue;
    const value = Array.isArray(v) ? v.join(', ') : String(v);
    out.push([k, SENSITIVE_HEADER.test(k) ? '[redacted]' : sanitizeText(value, 200)]);
  }
  return out.sort((a, b) => a[0].localeCompare(b[0]));
}

function excerpt(body: Buffer, contentType: string | undefined): Pick<NonNullable<Diagnostics['response']>, 'format' | 'excerpt' | 'truncated'> {
  if (body.length === 0) return { format: 'empty', truncated: false };
  const ct = (contentType ?? '').toLowerCase();
  const head = body.subarray(0, 64 * 1024);
  if (/^(image|audio|video|font)\/|octet-stream|zip|pdf|protobuf/.test(ct) || head.subarray(0, 512).includes(0)) return { format: 'binary', truncated: false };
  const text = head.toString('utf8');
  if (/json/.test(ct) || /^\s*[[{]/.test(text)) {
    try {
      const pretty = JSON.stringify(maskJson(JSON.parse(body.toString('utf8')), 0), null, 2);
      return clip(pretty, 'json');
    } catch {
      /* not valid JSON: fall through to text */
    }
  }
  if (/html/.test(ct) || /^\s*<(!doctype|html)/i.test(text)) {
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)?.[1]?.trim();
    const visible = text
      .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/[ \t]+/g, ' ')
      .replace(/\s*\n\s*/g, '\n')
      .trim();
    return clip(title && !visible.startsWith(title) ? `${title}\n${visible}` : visible, 'html');
  }
  return clip(text, 'text');
}

function clip(s: string, format: 'json' | 'text' | 'html'): Pick<NonNullable<Diagnostics['response']>, 'format' | 'excerpt' | 'truncated'> {
  const truncated = Buffer.byteLength(s) > EXCERPT_BYTES;
  const cut = truncated ? Buffer.from(s).subarray(0, EXCERPT_BYTES).toString('utf8').replace(/\uFFFD+$/, '') : s;
  return { format, excerpt: sanitizeBlock(cut, EXCERPT_BYTES + 8).replace(/…$/, ''), truncated };
}

/** Masks values under sensitive keys and bounds depth, array length and string length. */
export function maskJson(v: unknown, depth: number): unknown {
  if (depth > 8) return '…';
  if (Array.isArray(v)) {
    const head = v.slice(0, 20).map((x) => maskJson(x, depth + 1));
    return v.length > 20 ? [...head, `… ${v.length - 20} more`] : head;
  }
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = SENSITIVE_KEY.test(k) && x !== null && typeof x !== 'object' ? '[redacted]' : maskJson(x, depth + 1);
    return out;
  }
  if (typeof v === 'string' && v.length > 300) return v.slice(0, 300) + '…';
  return v;
}
