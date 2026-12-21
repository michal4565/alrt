import type { AuthProfile } from '../config/schema.js';
import { resolveSecret } from '../config/secrets.js';
import { urlPolicyError, type Mode } from '../config/catalog.js';
import { httpRequest, ProbeError, type HttpRequest } from './http.js';
import type { LookupFunction } from 'node:net';

export interface AuthContext {
  env: NodeJS.ProcessEnv;
  secretsDir?: string;
  mode: Mode;
  allowedHosts: string[];
  ca?: string[];
  lookup?: LookupFunction;
  now: () => number;
  maxBytes: number;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

/** OAuth2 client-credentials token cache. One in-flight request per profile; expiry with 60s skew. */
export class TokenCache {
  private cache = new Map<string, CachedToken>();
  private inflight = new Map<string, Promise<string>>();

  invalidate(profile: string): void {
    this.cache.delete(profile);
  }

  async get(name: string, p: Extract<AuthProfile, { type: 'oauth2' }>, ctx: AuthContext, timeoutMs: number): Promise<string> {
    const hit = this.cache.get(name);
    if (hit && hit.expiresAt > ctx.now()) return hit.token;
    const running = this.inflight.get(name);
    if (running) return running;
    const p2 = this.fetchToken(name, p, ctx, timeoutMs).finally(() => this.inflight.delete(name));
    this.inflight.set(name, p2);
    return p2;
  }

  private async fetchToken(name: string, p: Extract<AuthProfile, { type: 'oauth2' }>, ctx: AuthContext, timeoutMs: number): Promise<string> {
    const clientId = resolveSecret(p.clientIdEnv, ctx.env, ctx.secretsDir);
    const clientSecret = resolveSecret(p.clientSecretEnv, ctx.env, ctx.secretsDir);
    if (!clientId || !clientSecret) throw new ProbeError('MISSING_SECRET', `secret ${!clientId ? p.clientIdEnv : p.clientSecretEnv} is not available`);
    const raw = p.tokenUrl ?? (p.tokenUrlEnv ? ctx.env[p.tokenUrlEnv] : undefined);
    if (!raw) throw new ProbeError('CONFIG', 'token URL is not configured');
    const url = new URL(raw);
    const policy = urlPolicyError(url, ctx.mode, ctx.allowedHosts);
    if (policy) throw new ProbeError('HOST_NOT_ALLOWED', `token endpoint refused: ${policy}`);
    const form = new URLSearchParams({ grant_type: 'client_credentials' });
    if (p.scope) form.set('scope', p.scope);
    if (p.audience) form.set('audience', p.audience);
    const req: HttpRequest = {
      url,
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
        authorization: `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`,
      },
      body: form.toString(),
      timeoutMs,
      maxBytes: Math.min(ctx.maxBytes, 64 * 1024),
      ca: ctx.ca,
      lookup: ctx.lookup,
    };
    let res;
    try {
      res = await httpRequest(req);
    } catch (e) {
      const pe = e as ProbeError;
      throw new ProbeError('TOKEN_ENDPOINT', `token endpoint unreachable (${pe.code ?? 'error'})`);
    }
    if (res.status === 401 || res.status === 400 || res.status === 403) throw new ProbeError('TOKEN_ENDPOINT', `token endpoint rejected client credentials (HTTP ${res.status})`);
    if (res.status !== 200) throw new ProbeError('TOKEN_ENDPOINT', `token endpoint returned HTTP ${res.status}`);
    let body: { access_token?: unknown; expires_in?: unknown };
    try {
      body = JSON.parse(res.body.toString('utf8'));
    } catch {
      throw new ProbeError('TOKEN_ENDPOINT', 'token endpoint response is not JSON');
    }
    if (typeof body.access_token !== 'string' || !body.access_token) throw new ProbeError('TOKEN_ENDPOINT', 'token endpoint response has no access_token');
    const ttl = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in * 1000 : 300_000;
    const token = body.access_token;
    this.cache.set(name, { token, expiresAt: ctx.now() + Math.max(ttl - 60_000, ttl / 2) });
    return token;
  }
}

/** Returns the headers for an auth profile. Values never leave the server process. */
export async function authHeaders(
  profileName: string | undefined,
  profiles: Record<string, AuthProfile>,
  ctx: AuthContext,
  tokens: TokenCache,
  timeoutMs: number,
): Promise<Record<string, string>> {
  if (!profileName) return {};
  const p = profiles[profileName];
  const need = (n: string) => {
    const v = resolveSecret(n, ctx.env, ctx.secretsDir);
    if (!v) throw new ProbeError('MISSING_SECRET', `secret ${n} is not available`);
    return v;
  };
  switch (p.type) {
    case 'none':
      return {};
    case 'apiKey':
      return { [p.header.toLowerCase()]: need(p.secretEnv) };
    case 'bearer':
      return { authorization: `Bearer ${need(p.secretEnv)}` };
    case 'basic':
      return { authorization: `Basic ${Buffer.from(`${need(p.usernameEnv)}:${need(p.passwordEnv)}`).toString('base64')}` };
    case 'oauth2':
      return { authorization: `Bearer ${await tokens.get(profileName, p, ctx, timeoutMs)}` };
  }
}
