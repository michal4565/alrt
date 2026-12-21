import type { LookupFunction } from 'node:net';
import { urlPolicyError, type ResolvedCheck, type RuntimeCatalog } from '../config/catalog.js';
import { safeToken, sanitizeText } from '../util/sanitize.js';
import { evaluateAssertion } from './assert.js';
import { authHeaders, TokenCache, type AuthContext } from './auth.js';
import { buildDiagnostics, requestShape, type Diagnostics } from './evidence.js';
import { httpRequest, ProbeError, REASON_CLASS, type HttpResponse, type ReasonClass, type ReasonCode } from './http.js';

export type Outcome = 'ok' | 'slow' | 'fail' | 'error';

export interface ProbeResult {
  outcome: Outcome;
  reasonCode: ReasonCode;
  reasonClass: ReasonClass;
  httpStatus: number | null;
  durationMs: number;
  /** Sanitized one-line explanation. */
  detail: string;
  /** Sanitized description of what was observed (types/sizes, never raw values). */
  observed: string;
  attempts: number;
  retryAfterMs?: number;
  /** Evidence for anything other than a clean pass: timings, response headers and a masked excerpt. */
  diagnostics?: Diagnostics;
}

export interface ProbeDeps {
  catalog: RuntimeCatalog;
  env: NodeJS.ProcessEnv;
  secretsDir?: string;
  ca?: string[];
  lookup?: LookupFunction;
  now: () => number;
  tokens: TokenCache;
  limiter: HostLimiter;
  /** 'always' also returns evidence (including the body excerpt) for passing results; used only by unsaved test runs. */
  evidence?: 'failures' | 'always';
}

/** Bounds concurrency globally and per host. */
export class HostLimiter {
  private active = 0;
  private perHost = new Map<string, number>();
  private waiters: (() => void)[] = [];
  constructor(
    private max: number,
    private maxPerHost: number,
  ) {}
  async acquire(host: string): Promise<() => void> {
    while (this.active >= this.max || (this.perHost.get(host) ?? 0) >= this.maxPerHost) {
      await new Promise<void>((r) => this.waiters.push(r));
    }
    this.active++;
    this.perHost.set(host, (this.perHost.get(host) ?? 0) + 1);
    return () => {
      this.active--;
      this.perHost.set(host, (this.perHost.get(host) ?? 1) - 1);
      const w = this.waiters.splice(0);
      w.forEach((f) => f());
    };
  }
}

const TRANSIENT: ReasonCode[] = ['CONNECTION', 'TIMEOUT'];
const TRANSIENT_STATUS = [502, 503, 504];

function fail(code: ReasonCode, detail: string, extra: Partial<ProbeResult> = {}): ProbeResult {
  const cls = REASON_CLASS[code];
  return {
    outcome: cls === 'config' ? 'error' : 'fail',
    reasonCode: code,
    reasonClass: cls,
    httpStatus: null,
    durationMs: 0,
    detail: sanitizeText(detail),
    observed: sanitizeText(extra.observed ?? detail),
    attempts: 1,
    ...extra,
  };
}

export function buildRequestUrl(check: ResolvedCheck): URL {
  const u = new URL(check.url!);
  for (const [k, v] of Object.entries(check.request.params ?? {})) u.searchParams.set(k, v);
  return u;
}

function buildBody(check: ResolvedCheck): string | undefined {
  const r = check.request;
  if (r.type === 'graphql') {
    const name = /query\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(r.query ?? '')?.[1];
    return JSON.stringify({ query: r.query, operationName: r.operationName ?? name, variables: r.variables ?? {} });
  }
  if (r.method === 'POST' && r.body !== undefined) return JSON.stringify(r.body);
  return undefined;
}

/** Evaluates a received response against the check's expectations. */
export function evaluateResponse(check: ResolvedCheck, res: HttpResponse): ProbeResult {
  const status = res.status;
  const base = { httpStatus: status, durationMs: res.durationMs };
  const e = check.expect;
  if (!e.status.includes(status)) {
    const ra = Number(res.headers['retry-after']);
    if (status === 401) return fail('AUTHENTICATION', 'HTTP 401: credentials rejected; the service responded, so this is not by itself evidence of an outage', { ...base, observed: 'HTTP 401' });
    if (status === 403) return fail('AUTHORIZATION', 'HTTP 403: identity lacks permission; the service responded, so this is not by itself evidence of an outage', { ...base, observed: 'HTTP 403' });
    if (status === 429) return fail('THROTTLED', 'HTTP 429: rate limited by the provider', { ...base, observed: 'HTTP 429', retryAfterMs: Number.isFinite(ra) && ra > 0 ? Math.min(ra, 3600) * 1000 : undefined });
    if (status >= 300 && status < 400) return fail('REDIRECT', `HTTP ${status}: unexpected redirect (redirects are not followed)`, { ...base, observed: `HTTP ${status}` });
    return fail('HTTP_STATUS', `HTTP ${status}: expected ${e.status.join('/')}`, { ...base, observed: `HTTP ${status}` });
  }
  const ctype = String(res.headers['content-type'] ?? '');
  if (e.contentType && !ctype.toLowerCase().startsWith(e.contentType.toLowerCase())) {
    return fail('CONTENT_TYPE', `unexpected content type (expected ${e.contentType})`, { ...base, observed: `HTTP ${status}, content-type ${ctype.split(';')[0] || 'none'}` });
  }
  const needJson = check.request.type === 'graphql' || e.json || e.assertions.length > 0;
  let doc: unknown;
  if (needJson && check.request.method !== 'HEAD') {
    try {
      doc = JSON.parse(res.body.toString('utf8'));
    } catch {
      return fail('PARSE', 'response body is not valid JSON', { ...base, observed: `HTTP ${status}, ${res.body.length} bytes, not JSON` });
    }
  }
  if (check.request.type === 'graphql' && e.noGraphQLErrors !== false) {
    const g = doc as { errors?: unknown; data?: unknown };
    if (Array.isArray(g?.errors) && g.errors.length > 0) {
      const codes = [...new Set(g.errors.map((x) => safeToken((x as { extensions?: { code?: unknown } })?.extensions?.code)).filter(Boolean))];
      return fail('GRAPHQL_ERRORS', `GraphQL response contained ${g.errors.length} error(s)${codes.length ? ` [codes: ${codes.join(', ')}]` : ''}`, {
        ...base,
        observed: `HTTP ${status}, ${g.errors.length} GraphQL error(s)`,
      });
    }
    if (g?.data == null) return fail('GRAPHQL_ERRORS', 'GraphQL response has no data', { ...base, observed: `HTTP ${status}, data missing` });
  }
  for (const a of e.assertions) {
    const r = evaluateAssertion(doc, a);
    if (!r.ok) return fail('ASSERTION', `assertion failed: expected ${r.expected}`, { ...base, observed: `HTTP ${status}, ${r.observed}` });
  }
  const slow = res.durationMs > check.latencyBudgetMs;
  return {
    outcome: slow ? 'slow' : 'ok',
    reasonCode: slow ? 'SLOW' : 'OK',
    reasonClass: 'ok',
    httpStatus: status,
    durationMs: res.durationMs,
    detail: slow ? `valid response in ${res.durationMs}ms exceeds latency budget ${check.latencyBudgetMs}ms` : `valid response in ${res.durationMs}ms`,
    observed: `HTTP ${status}, valid, ${res.durationMs}ms`,
    attempts: 1,
  };
}

/**
 * Executes one probe with at most `retry.attempts` safe retries for transient failures inside a
 * bounded deadline. Exactly one final ProbeResult is returned per call.
 */
export async function runProbe(check: ResolvedCheck, deps: ProbeDeps, correlationId: string): Promise<ProbeResult> {
  if (!check.enabled) return fail('CONFIG', 'check is disabled');
  if (check.configError || !check.url) return fail('CONFIG', check.configError ?? 'URL unresolved');
  const url = buildRequestUrl(check);
  const shape = (headerNames: string[], body?: string) =>
    requestShape({ method: check.request.method, url, headerNames, auth: check.auth ? `${check.auth} (${deps.catalog.authProfiles[check.auth]?.type ?? 'unknown'})` : null, bodyBytes: body ? Buffer.byteLength(body) : 0 });
  const policy = urlPolicyError(url, deps.catalog.mode, deps.catalog.network.allowedHosts);
  if (policy) return { ...fail('HOST_NOT_ALLOWED', policy), diagnostics: buildDiagnostics({ request: shape([]), stage: 'pre-flight', includeBody: false }) };

  const authCtx: AuthContext = {
    env: deps.env,
    secretsDir: deps.secretsDir,
    mode: deps.catalog.mode,
    allowedHosts: deps.catalog.network.allowedHosts,
    ca: deps.ca,
    lookup: deps.lookup,
    now: deps.now,
    maxBytes: deps.catalog.network.maxResponseBytes,
  };
  const maxAttempts = 1 + (check.retry?.attempts ?? 0);
  const deadline = performance.now() + Math.min(check.policy.intervalMs / 2, check.timeoutMs * maxAttempts + (check.retry?.backoffMs ?? 0) * (maxAttempts - 1));
  const release = await deps.limiter.acquire(url.host);
  let last: ProbeResult | undefined;
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let sentHeaders: string[] = Object.keys(check.request.headers ?? {});
      let sentBody: string | undefined;
      let authDone = false;
      try {
        const headers: Record<string, string> = {
          'user-agent': 'orion-pulse/1',
          accept: 'application/json',
          'x-correlation-id': correlationId,
          ...Object.fromEntries(Object.entries(check.request.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
          ...(await authHeaders(check.auth, deps.catalog.authProfiles, authCtx, deps.tokens, check.timeoutMs)),
        };
        authDone = true;
        const body = buildBody(check);
        if (body) headers['content-type'] ??= 'application/json';
        sentHeaders = Object.keys(headers);
        sentBody = body;
        const remaining = Math.max(100, Math.min(check.timeoutMs, deadline - performance.now()));
        const res = await httpRequest({ url, method: check.request.method, headers, body, timeoutMs: remaining, maxBytes: deps.catalog.network.maxResponseBytes, ca: deps.ca, lookup: deps.lookup });
        last = { ...evaluateResponse(check, res), attempts: attempt };
        if (last.outcome !== 'ok' || deps.evidence === 'always') last.diagnostics = buildDiagnostics({ request: shape(sentHeaders, sentBody), response: res, includeBody: last.outcome === 'fail' || last.outcome === 'error' || deps.evidence === 'always' });
        if (res.status === 401 && check.auth && deps.catalog.authProfiles[check.auth]?.type === 'oauth2') deps.tokens.invalidate(check.auth);
        const transient = last.reasonCode === 'HTTP_STATUS' && TRANSIENT_STATUS.includes(res.status);
        if (!transient) return last;
      } catch (e) {
        const pe = e instanceof ProbeError ? e : new ProbeError('INTERNAL', 'unexpected probe error');
        last = {
          ...fail(pe.code, pe.message),
          attempts: attempt,
          diagnostics: buildDiagnostics({ request: shape(sentHeaders, sentBody), stage: authDone ? 'request' : pe.code === 'MISSING_SECRET' || pe.code === 'CONFIG' ? 'pre-flight' : 'token-endpoint', net: pe.net, includeBody: false }),
        };
        if (!TRANSIENT.includes(pe.code)) return last;
      }
      const backoff = check.retry?.backoffMs ?? 0;
      if (attempt < maxAttempts && performance.now() + backoff + 100 < deadline) await new Promise((r) => setTimeout(r, backoff));
      else break;
    }
    return last!;
  } finally {
    release();
  }
}
