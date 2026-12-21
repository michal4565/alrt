import { readFileSync } from 'node:fs';
import { normalize } from 'node:path';
import type { DatabaseSettings } from '../config/settings.js';

/**
 * TLS options for the PostgreSQL connection, from the same settings the other internal
 * applications use:
 *   DATABASE_SSL            '' = TLS only when a CA file is given, require/true = TLS, no-verify = TLS without checks
 *   POSTGRES_SSL_CA_FILE    CA that signed the server certificate
 *   POSTGRES_SSL_CHECK_IDENTITY  false = accept a certificate that names a different host
 *   POSTGRES_SSL_VERIFY     auto (verify; if the certificate is not trusted, connect anyway and warn), true, false
 */
export type TlsOptions = { rejectUnauthorized: boolean; ca?: string; checkServerIdentity?: () => undefined };
export type TlsChoice = { ssl?: TlsOptions; verified: boolean | null; reason: string };

export const CERT_ERROR =
  /self[- ]signed|unable to verify|UNABLE_TO_VERIFY|unable to get (local )?issuer|DEPTH_ZERO|CERT_[A-Z_]+|certificate (has expired|is not yet valid|chain)|hostname\/IP|Hostname\/IP does not match/i;

export function verifyMode(v: string | undefined): 'true' | 'false' | 'auto' {
  const s = String(v ?? '').trim().toLowerCase();
  if (/^(1|true|yes|on|strict|require)$/.test(s)) return 'true';
  if (/^(0|false|no|off|skip|insecure)$/.test(s)) return 'false';
  return 'auto';
}

const noVerify = (mode: string) => /^no-?verify$/i.test(mode);
const wanted = (mode: string, ca?: string) => /^(1|true|require|verify|no-?verify)$/i.test(mode) || !!ca;

function readCa(file: string): string {
  try {
    return readFileSync(normalize(file), 'utf8');
  } catch (e) {
    throw new Error(`POSTGRES_SSL_CA_FILE: the file "${file}" cannot be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
  }
}

function options(d: DatabaseSettings, ca: string | undefined, verify: boolean): TlsOptions {
  const o: TlsOptions = { rejectUnauthorized: verify };
  if (ca) o.ca = ca;
  if (!verify || !d.sslCheckIdentity) o.checkServerIdentity = () => undefined;
  return o;
}

/**
 * Decides the TLS options. In auto mode `probe` is called with the verifying options; when it fails
 * only because the certificate is not trusted, the connection continues without verification and
 * the reason is returned so it can be logged.
 */
export async function resolveTls(d: DatabaseSettings, fallbackCa: string | undefined, probe: (ssl: TlsOptions) => Promise<void>): Promise<TlsChoice> {
  const ca = d.sslCaFile ? readCa(d.sslCaFile) : fallbackCa;
  if (!wanted(d.sslMode, ca)) return { verified: null, reason: '' };
  const how = verifyMode(d.sslVerify);
  if (how === 'false' || noVerify(d.sslMode)) {
    return { ssl: options(d, ca, false), verified: false, reason: how === 'false' ? 'POSTGRES_SSL_VERIFY=false' : 'DATABASE_SSL=no-verify' };
  }
  const strict = options(d, ca, true);
  if (how === 'true') return { ssl: strict, verified: true, reason: '' };
  try {
    await probe(strict);
    return { ssl: strict, verified: true, reason: '' };
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (CERT_ERROR.test(`${err.code ?? ''} ${err.message ?? ''}`)) return { ssl: options(d, ca, false), verified: false, reason: String(err.message ?? err.code) };
    return { ssl: strict, verified: true, reason: '' };
  }
}
