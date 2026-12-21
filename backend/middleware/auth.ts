import { timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Settings } from '../config/settings.js';
import { resolveSecret } from '../config/secrets.js';
import type { Actor } from '../engine/support.js';
import { groupKey } from '../auth/ldap.js';
import { effectiveRole, type UserRow, type UserStore } from '../auth/users.js';

export type Role = 'viewer' | 'operator' | 'admin';
const RANK: Record<Role, number> = { viewer: 1, operator: 2, admin: 3 };

export function hasRole(actor: Actor | undefined, needed: Role): boolean {
  return !!actor && actor.role !== 'system' && RANK[actor.role] >= RANK[needed];
}

/** Matches directory groups by name or by the CN of a DN, case-insensitively. */
export function roleFromGroups(groups: string[], s: Settings): Role | null {
  const g = new Set(groups.map(groupKey).filter(Boolean));
  const has = (list: string[]) => list.some((x) => g.has(groupKey(x)));
  if (has(s.auth.adminGroups)) return 'admin';
  if (has(s.auth.operatorGroups)) return 'operator';
  if (has(s.auth.viewerGroups)) return 'viewer';
  return null;
}

/** Role at sign-in: demo account role, bootstrap administrators, an administrator's override, then groups, then the default. */
export function levelFor(id: { username: string; email?: string | null; groups: string[]; mockRole?: Role }, existing: UserRow | undefined, s: Settings): Role | null {
  const admins = s.auth.ldap.adminUsers;
  if (admins.includes(id.username.toLowerCase()) || (id.email && admins.includes(id.email.toLowerCase()))) return 'admin';
  if (existing?.role_override) return existing.role_override;
  return id.mockRole ?? roleFromGroups(id.groups, s) ?? s.auth.ldap.defaultRole;
}

export function readCookie(req: Request, name: string): string {
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.cookie ?? '');
  if (!m) return '';
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return '';
  }
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function isLoopback(addr: string | undefined): boolean {
  return !!addr && /^(127\.|::1$|::ffff:127\.)/.test(addr);
}

/** Minimal actor identifier for audit: a username or subject, never an email or display name. */
function actorId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.split('@')[0].trim();
  return /^[A-Za-z0-9._:-]{1,80}$/.test(v) ? v : null;
}

/**
 * Server-enforced authentication. Production supports
 *  - proxy: a trusted authenticating proxy (e.g. oauth2-proxy sidecar) on loopback that adds user/group
 *    headers plus a shared secret header; headers from any other source are ignored.
 *  - oidc: Bearer JWTs validated against the enterprise issuer's JWKS (issuer + audience checked).
 * Local mode uses a fixed demo actor and binds to 127.0.0.1 only.
 */
export function createAuthenticator(s: Settings, env: NodeJS.ProcessEnv, users?: UserStore, now: () => number = Date.now): (req: Request) => Promise<Actor | null> {
  if (s.auth.mode === 'local') {
    if (s.mode !== 'local') throw new Error('local authentication is not allowed in production');
    return async () => ({ id: 'local-demo', role: s.auth.localRole });
  }
  if (s.auth.mode === 'ldap') {
    if (!users) throw new Error('directory sign-in needs the user store');
    return async (req) => {
      const r = await users.resolve(readCookie(req, s.auth.cookieName), now());
      if (!r) return null;
      return { id: r.user.username, role: effectiveRole(r.user)!, session: r.session.id };
    };
  }
  // proxy and oidc: the identity comes from the platform; the user registry adds the administrator's
  // override, the disabled flag and the record of who has used Pulse.
  const known = new Map<string, { at: number; role: Role | null }>();
  const registered = async (id: string, groups: string[], email: string | null, name: string | null, source: string): Promise<Actor> => {
    const t = now();
    // Keyed by identity and groups, so a group change at the identity provider applies on the next request.
    const cacheKey = `${id}|${groups.map(groupKey).sort().join(',')}`;
    const cached = known.get(cacheKey);
    let role: Role | null;
    if (cached && t - cached.at < 60_000) role = cached.role;
    else {
      const existing = await users?.byUsername(id);
      const directoryRole = levelFor({ username: id, email, groups }, undefined, s);
      const row = users ? await users.seen({ username: id, email, name, source, role: directoryRole, groupCount: groups.length, login: !cached }, t) : undefined;
      role = row ? effectiveRole(row) : directoryRole;
      if (existing?.disabled) role = null;
      if (known.size > 2000) known.clear();
      known.set(cacheKey, { at: t, role });
    }
    return role ? { id, role } : { id, role: 'none' as never };
  };
  if (s.auth.mode === 'proxy') {
    return async (req) => {
      const secret = resolveSecret(s.auth.proxySecretEnv, env, s.secretsDir);
      if (!secret) return null; // fail closed
      const presented = req.header(s.auth.proxySecretHeader) ?? '';
      if (!isLoopback(req.socket.remoteAddress) || !safeEqual(presented, secret)) return null;
      const id = actorId(req.header(s.auth.proxyUserHeader));
      if (!id) return null;
      const email = req.header('x-forwarded-email') ?? null;
      return registered(id.toLowerCase(), (req.header(s.auth.proxyGroupsHeader) ?? '').split(','), email && /^[^\s@]+@[^\s@]+$/.test(email) ? email.toLowerCase() : null, null, 'proxy');
    };
  }
  if (s.auth.mode === 'oidc') {
    let jwks: JWTVerifyGetKey | null = null;
    return async (req) => {
      const h = req.header('authorization') ?? '';
      const m = /^Bearer\s+(.+)$/i.exec(h);
      if (!m) return null;
      try {
        jwks ??= createRemoteJWKSet(new URL(s.auth.oidcJwksUrl!), { timeoutDuration: 5000, cooldownDuration: 30_000 });
        const { payload } = await jwtVerify(m[1], jwks, { issuer: s.auth.oidcIssuer, audience: s.auth.oidcAudience, clockTolerance: 30 });
        const id = actorId(payload.preferred_username ?? payload.sub);
        if (!id) return null;
        const claim = payload[s.auth.groupsClaim];
        const groups = Array.isArray(claim) ? claim.map(String) : typeof claim === 'string' ? claim.split(',') : [];
        const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : null;
        const name = typeof payload.name === 'string' ? payload.name.slice(0, 120) : null;
        return registered(id.toLowerCase(), groups, email, name, 'oidc');
      } catch {
        return null;
      }
    };
  }
  throw new Error('authentication is not configured');
}
