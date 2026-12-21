import http from 'node:http';
import https from 'node:https';
import { rootCertificates } from 'node:tls';
import type { LookupFunction } from 'node:net';

export type ReasonCode =
  | 'OK'
  | 'SLOW'
  | 'DNS'
  | 'CONNECTION'
  | 'TLS'
  | 'TIMEOUT'
  | 'AUTHENTICATION'
  | 'AUTHORIZATION'
  | 'THROTTLED'
  | 'HTTP_STATUS'
  | 'REDIRECT'
  | 'CONTENT_TYPE'
  | 'PARSE'
  | 'GRAPHQL_ERRORS'
  | 'ASSERTION'
  | 'RESPONSE_TOO_LARGE'
  | 'TOKEN_ENDPOINT'
  | 'MISSING_SECRET'
  | 'HOST_NOT_ALLOWED'
  | 'CONFIG'
  | 'INTERNAL';

export type ReasonClass = 'ok' | 'availability' | 'tls' | 'credential' | 'throttling' | 'contract' | 'config';

export const REASON_CLASS: Record<ReasonCode, ReasonClass> = {
  OK: 'ok',
  SLOW: 'ok',
  DNS: 'availability',
  CONNECTION: 'availability',
  TIMEOUT: 'availability',
  TLS: 'tls',
  AUTHENTICATION: 'credential',
  AUTHORIZATION: 'credential',
  TOKEN_ENDPOINT: 'credential',
  THROTTLED: 'throttling',
  HTTP_STATUS: 'availability',
  REDIRECT: 'contract',
  CONTENT_TYPE: 'contract',
  PARSE: 'contract',
  GRAPHQL_ERRORS: 'contract',
  ASSERTION: 'contract',
  RESPONSE_TOO_LARGE: 'contract',
  MISSING_SECRET: 'config',
  HOST_NOT_ALLOWED: 'config',
  CONFIG: 'config',
  INTERNAL: 'config',
};

/** Error with a reason code and a message that is already safe to store and display. */
export class ProbeError extends Error {
  /** Connection-level evidence gathered before the failure (timings, socket error code). */
  net?: NetEvidence;
  constructor(
    public code: ReasonCode,
    message: string,
    public retryAfterMs?: number,
  ) {
    super(message);
  }
}

/** Phase timings of one exchange, in milliseconds from the start of the request. */
export interface Timings {
  dnsMs?: number;
  connectMs?: number;
  tlsMs?: number;
  firstByteMs?: number;
  totalMs: number;
}

export interface NetEvidence {
  timings: Timings;
  /** Remote address and port actually connected to. */
  remote?: string;
  /** Low-level error code such as ECONNREFUSED or CERT_HAS_EXPIRED. */
  errno?: string;
  tlsProtocol?: string;
  /** Leaf certificate summary; never the whole chain. */
  cert?: { subject?: string; issuer?: string; validTo?: string };
}

export interface HttpRequest {
  url: URL;
  method: 'GET' | 'HEAD' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxBytes: number;
  ca?: string[];
  lookup?: LookupFunction;
}

export interface HttpResponse {
  status: number;
  statusText?: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  durationMs: number;
  net?: NetEvidence;
}

const TLS_CODES = /^(CERT_|ERR_TLS_|ERR_SSL_|UNABLE_TO_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|EPROTO|HOSTNAME_MISMATCH|ERR_OSSL)/;

/** Maps a low-level socket/TLS error to a reason code without keeping the error object. */
export function classifyNetworkError(err: unknown): ProbeError {
  if (err instanceof ProbeError) return err;
  const code = String((err as { code?: unknown })?.code ?? '');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_FAIL' || code === 'EAI_NONAME') return new ProbeError('DNS', `DNS resolution failed (${code})`);
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return new ProbeError('TIMEOUT', `connection timed out (${code})`);
  if (TLS_CODES.test(code)) return new ProbeError('TLS', `TLS verification or handshake failed (${code})`);
  if (/^E[A-Z]+$/.test(code)) return new ProbeError('CONNECTION', `connection failed (${code})`);
  return new ProbeError('CONNECTION', 'connection failed');
}

/**
 * One HTTP exchange with a hard deadline and a bounded response size. Redirects are never followed.
 * TLS certificates are always verified; extra enterprise CAs are appended to the default trust store.
 */
export function httpRequest(req: HttpRequest): Promise<HttpResponse> {
  const started = performance.now();
  const isHttps = req.url.protocol === 'https:';
  const mod = isHttps ? https : http;
  const net: NetEvidence = { timings: { totalMs: 0 } };
  const at = () => Math.round(performance.now() - started);
  const withNet = (e: ProbeError, err?: unknown): ProbeError => {
    net.timings.totalMs = at();
    const code = (err as { code?: unknown } | undefined)?.code;
    if (typeof code === 'string' && /^[A-Z0-9_]{2,60}$/.test(code)) net.errno = code;
    e.net = net;
    return e;
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        fn();
      }
    };
    const options: https.RequestOptions = {
      method: req.method,
      hostname: req.url.hostname.replace(/^\[|\]$/g, ''),
      port: req.url.port || (isHttps ? 443 : 80),
      path: req.url.pathname + req.url.search,
      headers: { ...req.headers, ...(req.body ? { 'content-length': Buffer.byteLength(req.body).toString() } : {}) },
      agent: false,
      lookup: req.lookup,
    };
    if (isHttps) {
      options.rejectUnauthorized = true;
      if (req.ca?.length) options.ca = [...rootCertificates, ...req.ca];
    }
    const r = mod.request(options, (res) => {
      net.timings.firstByteMs = at();
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > req.maxBytes) {
          r.destroy();
          done(() => reject(withNet(new ProbeError('RESPONSE_TOO_LARGE', `response exceeded ${req.maxBytes} bytes`))));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () =>
        done(() => {
          const durationMs = at();
          net.timings.totalMs = durationMs;
          resolve({ status: res.statusCode ?? 0, statusText: res.statusMessage, headers: res.headers, body: Buffer.concat(chunks), durationMs, net });
        }),
      );
      res.on('error', (e) => done(() => reject(withNet(classifyNetworkError(e), e))));
    });
    r.on('socket', (sock) => {
      sock.once('lookup', () => (net.timings.dnsMs = at()));
      sock.once('connect', () => {
        net.timings.connectMs = at();
        if (sock.remoteAddress) net.remote = `${sock.remoteAddress}:${sock.remotePort}`;
      });
      sock.once('secureConnect', () => {
        net.timings.tlsMs = at();
        const t = sock as import('node:tls').TLSSocket;
        net.tlsProtocol = t.getProtocol?.() ?? undefined;
        const c = t.getPeerCertificate?.();
        if (c && c.subject) net.cert = { subject: certName(c.subject), issuer: certName(c.issuer), validTo: c.valid_to };
      });
    });
    const timer = setTimeout(() => {
      r.destroy();
      done(() => reject(withNet(new ProbeError('TIMEOUT', `no complete response within ${req.timeoutMs}ms`))));
    }, req.timeoutMs);
    r.on('error', (e) => done(() => reject(withNet(classifyNetworkError(e), e))));
    if (req.body) r.write(req.body);
    r.end();
  });
}

function certName(n: unknown): string | undefined {
  const o = n as Record<string, string | string[]> | undefined;
  const v = o?.CN ?? o?.O;
  return typeof v === 'string' ? v.slice(0, 120) : Array.isArray(v) ? String(v[0]).slice(0, 120) : undefined;
}
