import type { Request, Response } from 'express';
import { AuthError, bareUsername, type Identity } from '../auth/ldap.js';
import { publicUser, ROLE_LABEL } from '../auth/users.js';
import { audit } from '../engine/support.js';
import { sanitizeText } from '../util/sanitize.js';
import { HttpError, wrap, type ApiContext } from '../http/shared.js';
import { levelFor, readCookie } from '../middleware/auth.js';

const MAX_FAILS = 5;
const PAUSE_MS = 10 * 60_000;

const isSecure = (req: Request) => req.secure || String(req.header('x-forwarded-proto') ?? '').split(',')[0].trim() === 'https';

function setCookie(req: Request, res: Response, name: string, value: string, maxAgeSec?: number) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (isSecure(req)) parts.push('Secure');
  if (maxAgeSec !== undefined) parts.push(`Max-Age=${maxAgeSec}`);
  res.append('Set-Cookie', parts.join('; '));
}

/**
 * Sign-in routes. They sit before the authentication middleware: the session endpoint tells the
 * page whether a sign-in form is needed, and login/logout manage the session cookie.
 */

export function createSignInController(ctx: ApiContext) {
  const { settings, clock, db } = ctx;
  const failures = new Map<string, { n: number; until: number }>();
  const paused = (k: string) => {
    const f = failures.get(k);
    return f && f.n >= MAX_FAILS && clock.now() < f.until ? Math.ceil((f.until - clock.now()) / 60_000) : 0;
  };
  const anon = (req: Request) => ({ id: `anonymous@${sanitizeText(req.ip ?? '', 40)}`, role: 'viewer' as const });

  const session = wrap(async function session(req, res) {
    res.setHeader('cache-control', 'no-store');
    const mode = settings.auth.mode;
    const base = { mode, sessionHours: settings.auth.sessionHours, idleMinutes: settings.auth.idleMinutes, roles: ROLE_LABEL, demoAccounts: settings.mode === 'local' ? settings.auth.ldap.mockUsers.map((u) => ({ id: u.id, role: u.role, name: u.name })) : [] };
    if (mode !== 'ldap') return res.json({ ...base, signInRequired: false });
    const r = await ctx.users.resolve(readCookie(req, settings.auth.cookieName), clock.now());
    const missing = ctx.directory.problems();
    res.json({ ...base, signInRequired: true, authenticated: !!r, user: r ? publicUser(r.user) : null, ldap: { ready: missing.length === 0, missing } });
  });

  const login = wrap(async function login(req, res) {
    if (settings.auth.mode !== 'ldap') throw new HttpError(400, 'this installation does not use user ID and password sign-in');
    const { username, password } = (req.body ?? {}) as { username?: unknown; password?: unknown };
    const key = bareUsername(String(username ?? '')).toLowerCase();
    const wait = key && paused(key);
    if (wait) throw new HttpError(429, `Too many wrong passwords for this user ID. Try again in ${wait} minute(s).`);
    let identity: Identity;
    try {
      identity = await ctx.directory.authenticate(username, password);
    } catch (e) {
      if (e instanceof AuthError) {
        if (e.status === 401 && key) {
          const f = failures.get(key) ?? { n: 0, until: 0 };
          failures.set(key, { n: f.n + 1, until: clock.now() + PAUSE_MS });
          if (failures.size > 5000) for (const [k, v] of failures) if (clock.now() >= v.until) failures.delete(k);
          await audit(db, clock.now(), anon(req), 'auth.failed', key.slice(0, 64), { reason: 'wrong user ID or password', attempt: f.n + 1 }, req.correlationId);
        }
        throw new HttpError(e.status, e.message);
      }
      throw e;
    }
    failures.delete(key);
    const existing = await ctx.users.byUsername(identity.username);
    if (existing?.disabled) {
      await audit(db, clock.now(), anon(req), 'auth.denied', identity.username, { reason: 'account disabled in Pulse' }, req.correlationId);
      throw new HttpError(403, 'Your access to Pulse has been turned off. Ask a Pulse administrator.');
    }
    const directoryRole = levelFor(identity, undefined, settings);
    const role = existing?.role_override ?? directoryRole;
    if (!role) {
      await audit(db, clock.now(), anon(req), 'auth.denied', identity.username, { reason: 'no Pulse group', groups: identity.groups.length }, req.correlationId);
      throw new HttpError(403, 'You signed in correctly, but your directory groups do not give access to Pulse. Ask a Pulse administrator to add you.');
    }
    const user = await ctx.users.seen({ username: identity.username, email: identity.email, name: identity.name, source: identity.mockRole ? 'demo' : 'ldap', role: directoryRole, groupCount: identity.groups.length, login: true }, clock.now());
    const { token, session } = await ctx.users.createSession(user, { ip: req.ip, userAgent: req.header('user-agent'), via: 'ldap' }, clock.now());
    setCookie(req, res, settings.auth.cookieName, token, settings.auth.sessionHours * 3600);
    await audit(db, clock.now(), { id: user.username, role: role, session: session.id }, 'auth.login', user.username, { role, via: user.source }, req.correlationId);
    res.json({ ok: true, user: publicUser(user) });
  });

  const logout = wrap(async function logout(req, res) {
    const token = readCookie(req, settings.auth.cookieName);
    const s = token ? await ctx.users.endByToken(token, 'signed out', clock.now()) : null;
    if (s) {
      const u = await db.get<{ username: string }>('SELECT username FROM users WHERE id = ?', [s.user_id]);
      if (u) await audit(db, clock.now(), { id: u.username, role: 'viewer', session: s.id }, 'auth.logout', u.username, { minutes: Math.round((clock.now() - Number(s.created_at)) / 60_000) }, req.correlationId);
    }
    setCookie(req, res, settings.auth.cookieName, '', 0);
    res.json({ ok: true });
  });

  return { session, login, logout };
}
