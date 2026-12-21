import { useState } from 'react';
import { Copy, Lock } from 'lucide-react';
import { fmtMs } from './Telemetry';
import type { Diagnostics } from '../types';

const STAGE: Record<string, string> = {
  'pre-flight': 'Before sending (configuration or credentials)',
  'token-endpoint': 'Getting an access token',
  request: 'Calling the API',
};

const ERRNO: Record<string, string> = {
  ENOTFOUND: 'The host name does not resolve (DNS).',
  EAI_AGAIN: 'DNS lookup timed out or the resolver is unavailable.',
  ECONNREFUSED: 'The host refused the connection: nothing is listening on that port.',
  ECONNRESET: 'The connection was cut by the remote side or a proxy.',
  ETIMEDOUT: 'No answer within the time limit.',
  EHOSTUNREACH: 'No network route to the host.',
  CERT_HAS_EXPIRED: 'The server certificate has expired.',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'The server uses a self-signed certificate that is not trusted.',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'The certificate chain cannot be verified against the trusted CAs.',
  ERR_TLS_CERT_ALTNAME_INVALID: 'The certificate does not match the host name.',
};

/** What the API actually answered: timing breakdown, request shape, response status, headers and a masked body excerpt. */
export function Evidence({ d, compact }: { d: Diagnostics | null | undefined; compact?: boolean }) {
  const [copied, setCopied] = useState(false);
  if (!d) return <p className="small muted">No technical detail was recorded for this result.</p>;
  const t = d.timings;
  const phases = t
    ? [
        { k: 'DNS', v: t.dnsMs, c: 'var(--chart-4)' },
        { k: 'Connect', v: t.connectMs, c: 'var(--chart-2)' },
        { k: 'TLS', v: t.tlsMs, c: 'var(--chart-3)' },
        { k: 'Waiting', v: t.firstByteMs != null ? t.firstByteMs - (t.tlsMs ?? 0) - (t.connectMs ?? 0) - (t.dnsMs ?? 0) : undefined, c: 'var(--chart-1)' },
        { k: 'Download', v: t.firstByteMs != null ? t.totalMs - t.firstByteMs : undefined, c: 'var(--ok)' },
      ].filter((p) => p.v != null && p.v >= 0)
    : [];
  const total = t?.totalMs || 1;
  const r = d.response;
  const tone = !r ? 'down' : r.status >= 500 ? 'down' : r.status >= 400 ? 'warn' : 'ok';
  return (
    <div className={`evidence ${compact ? 'compact' : ''}`}>
      <div className="ev-head">
        {r ? (
          <span className={`ev-status ${tone}`}>
            HTTP {r.status}
            {r.statusText ? ` ${r.statusText}` : ''}
          </span>
        ) : (
          <span className="ev-status down">No HTTP response</span>
        )}
        {d.errno && <span className="badge down mono">{d.errno}</span>}
        <span className="small muted">{STAGE[d.stage] ?? d.stage}</span>
        <span className="spacer" />
        {t && <span className="mono small">{fmtMs(t.totalMs)}</span>}
      </div>
      {d.errno && ERRNO[d.errno] && <p className="small ev-explain">{ERRNO[d.errno]}</p>}
      {phases.length > 0 && (
        <div className="ev-timing">
          <div className="ev-bar" role="img" aria-label={phases.map((p) => `${p.k} ${fmtMs(p.v)}`).join(', ')}>
            {phases.map((p) => (
              <span key={p.k} style={{ width: `${Math.max(1.5, ((p.v ?? 0) / total) * 100)}%`, background: p.c }} title={`${p.k}: ${fmtMs(p.v)}`} />
            ))}
          </div>
          <div className="ev-legend">
            {phases.map((p) => (
              <span key={p.k}>
                <i style={{ background: p.c }} />
                {p.k} <b>{fmtMs(p.v)}</b>
              </span>
            ))}
          </div>
        </div>
      )}
      {d.restricted ? (
        <p className="small muted row">
          <Lock size={13} /> Response headers and body are shown to operators and administrators.
        </p>
      ) : (
        <>
          {d.request && (
            <dl className="ev-kv">
              <dt>Request</dt>
              <dd className="mono">
                {d.request.method} {d.request.url}
                {d.request.params.length > 0 && <span className="muted"> ?{d.request.params.map((p) => `${p}=…`).join('&')}</span>}
              </dd>
              {d.request.auth && (
                <>
                  <dt>Credentials</dt>
                  <dd>{d.request.auth}</dd>
                </>
              )}
              {d.remote && (
                <>
                  <dt>Connected to</dt>
                  <dd className="mono">{d.remote}</dd>
                </>
              )}
              {d.tlsProtocol && (
                <>
                  <dt>TLS</dt>
                  <dd className="mono">
                    {d.tlsProtocol}
                    {d.cert?.subject && ` · ${d.cert.subject}`}
                    {d.cert?.validTo && <span className="muted"> · valid to {d.cert.validTo}</span>}
                  </dd>
                </>
              )}
              {r?.contentType && (
                <>
                  <dt>Response type</dt>
                  <dd className="mono">
                    {r.contentType} · {r.bytes.toLocaleString()} bytes
                  </dd>
                </>
              )}
            </dl>
          )}
          {r && r.headers.length > 0 && !compact && (
            <details className="ev-details">
              <summary>Response headers ({r.headers.length})</summary>
              <table className="ev-headers mono">
                <tbody>
                  {r.headers.map(([k, v], i) => (
                    <tr key={i}>
                      <td>{k}</td>
                      <td>{v}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          )}
          {r?.excerpt != null && r.excerpt !== '' && (
            <div className="ev-body">
              <div className="ev-body-head">
                <span>Response body {r.truncated ? '(first 2 KB)' : ''}</span>
                <span className="muted xs">tokens, emails and secrets are masked</span>
                <span className="spacer" />
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={async () => {
                    await navigator.clipboard?.writeText(r.excerpt ?? '');
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  }}
                >
                  <Copy size={12} /> {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
              <pre>{r.excerpt}</pre>
            </div>
          )}
          {r && !r.excerpt && <p className="xs muted">Body: {r.format === 'empty' ? 'empty' : r.format === 'binary' ? 'binary content (not shown)' : 'not recorded'}</p>}
        </>
      )}
    </div>
  );
}
