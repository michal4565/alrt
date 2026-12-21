import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client } from 'ldapts';
import type { LdapSettings } from '../config/settings.js';
import { ldapProblems } from '../config/settings.js';
import { resolveSecret } from '../config/secrets.js';
import type { Logger } from '../util/log.js';

/**
 * Directory sign-in (Active Directory or any LDAP v3 directory).
 *
 * Two ways to find the person, as in the other internal tools that use the directory:
 *  1. Service account (preferred): bind as PULSE_LDAP_SERVICE_DN, search PULSE_LDAP_BASE_DN with
 *     PULSE_LDAP_SEARCH_FILTER, then bind as the one entry found with the person's password.
 *  2. Direct bind: bind as user@PULSE_LDAP_DOMAIN_SUFFIX (or PULSE_LDAP_BIND_TEMPLATE), then read
 *     the person's own entry for name, email and groups.
 *
 * The person only ever sees "Invalid user ID or password." for a wrong ID, a wrong password, a
 * disabled account or an ambiguous match; the precise reason goes to the server log for the
 * operators. Passwords are never logged or stored.
 */

export const BAD_LOGIN = 'Invalid user ID or password.';

export class AuthError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface Identity {
  username: string;
  email: string;
  name: string;
  groups: string[];
  /** Fixed role for local demo accounts. */
  mockRole?: 'viewer' | 'operator' | 'admin';
}

/** The subset of an LDAP client that sign-in uses; tests pass a fake. */
export interface DirectoryClient {
  bind(dn: string, password: string): Promise<void>;
  search(base: string, opts: { scope: 'sub'; filter: string; attributes: string[]; sizeLimit: number; timeLimit: number }): Promise<{ searchEntries: Record<string, unknown>[] }>;
  unbind(): Promise<void>;
}

const ATTRIBUTES = ['sAMAccountName', 'userPrincipalName', 'uid', 'displayName', 'givenName', 'sn', 'mail', 'memberOf', 'distinguishedName', 'userAccountControl'];

export const validUsername = (u: unknown): u is string => typeof u === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}([@\\][A-Za-z0-9._-]{1,100})?$/.test(u.trim());
export const bareUsername = (u: string) => String(u).trim().replace(/^.*\\/, '').replace(/@.*$/, '');
/** RFC 4515 escaping for values placed in a search filter. */
export const escapeFilter = (v: string) => String(v).replace(/[\\*()\0]/g, (c) => `\\${c.charCodeAt(0).toString(16).padStart(2, '0')}`);

export function bindName(l: LdapSettings, username: string): string {
  const u = String(username).trim();
  if (l.bindTemplate) return l.bindTemplate.replace(/\{username\}/g, bareUsername(u));
  if (u.includes('@') || u.includes('\\')) return u;
  return `${u}${l.domainSuffix.startsWith('@') ? '' : '@'}${l.domainSuffix}`;
}

/** Group key used to compare directory groups with configured groups: the CN of a DN, case-insensitive. */
export function groupKey(g: string): string {
  const s = String(g).trim();
  const cn = /^cn=([^,]+)/i.exec(s)?.[1];
  return (cn ?? s).trim().toLowerCase();
}

const AD_REASON: Record<string, string> = {
  '525': 'the user ID does not exist in this directory',
  '52e': 'the password is wrong (or the bind name has the wrong form)',
  '530': 'sign-in is not allowed at this time of day',
  '531': 'sign-in is not allowed from this workstation',
  '532': 'the password has expired',
  '533': 'the account is disabled',
  '701': 'the account has expired',
  '773': 'the user must change the password first',
  '775': 'the account is locked',
};

export class Directory {
  constructor(
    private l: LdapSettings,
    private env: NodeJS.ProcessEnv,
    private log: Logger,
    private secretsDir?: string,
    private createClient: () => DirectoryClient = () => defaultClient(l),
  ) {}

  problems(): string[] {
    return ldapProblems(this.l, this.env, this.secretsDir);
  }

  private explain(e: unknown, bound: string): AuthError {
    const err = e as { code?: unknown; name?: unknown; message?: unknown };
    const text = `${String(err.code ?? '')} ${String(err.name ?? '')} ${String(err.message ?? '')}`;
    if (/InvalidCredentials|invalid credentials|\b49\b/i.test(text)) {
      const data = /data ([0-9a-f]{3})/i.exec(text)?.[1]?.toLowerCase();
      this.log.warn('directory refused sign-in', { bindAs: bound, reason: (data && AD_REASON[data]) || 'invalid credentials', adCode: data ?? null });
      return new AuthError(401, BAD_LOGIN);
    }
    if (/self[- ]signed|unable to verify|UNABLE_TO_GET_ISSUER|CERT_|certificate/i.test(text)) {
      this.log.error('directory certificate is not trusted', { hint: 'set PULSE_LDAP_CA_FILE or PULSE_CA_FILE to the issuing CA' });
      return new AuthError(503, 'The directory server could not be trusted (certificate). Tell the Pulse administrators.');
    }
    if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ECONNRESET|timeout|socket/i.test(text)) {
      this.log.error('directory unreachable', { url: this.l.url, code: String(err.code ?? '').slice(0, 40) });
      return new AuthError(503, 'The directory server could not be reached. Try again in a moment; tell the Pulse administrators if it keeps happening.');
    }
    this.log.error('directory sign-in failed unexpectedly', { error: String(err.name ?? 'Error') });
    return new AuthError(502, 'The directory sign-in failed unexpectedly. Tell the Pulse administrators.');
  }

  private identityFrom(a: Record<string, unknown>, user: string): Identity {
    const first = (k: string) => {
      const key = Object.keys(a).find((x) => x.toLowerCase() === k.toLowerCase());
      const v = key ? a[key] : undefined;
      return String(Array.isArray(v) ? (v[0] ?? '') : (v ?? ''));
    };
    const all = (k: string) => {
      const key = Object.keys(a).find((x) => x.toLowerCase() === k.toLowerCase());
      const v = key ? a[key] : undefined;
      return (Array.isArray(v) ? v : v == null ? [] : [v]).map(String);
    };
    const id = (first('sAMAccountName') || first('uid') || bareUsername(user)).toLowerCase();
    const domain = this.l.domainSuffix.replace(/^@/, '');
    const email = (first('mail') || (domain ? `${id}@${domain}` : '')).toLowerCase();
    const name = first('displayName') || [first('givenName'), first('sn')].filter(Boolean).join(' ') || id;
    return { username: id, email, name, groups: all('memberOf') };
  }

  async authenticate(username: unknown, password: unknown): Promise<Identity> {
    const missing = this.problems();
    if (missing.length) throw new AuthError(503, `Directory sign-in is not set up yet. Missing: ${missing.join(', ')}.`);
    if (!validUsername(username) || typeof password !== 'string' || !password || password.length > 256 || password.includes('\0')) {
      throw new AuthError(400, 'Enter your user ID and password.');
    }
    const user = username.trim();
    const mock = this.l.mockUsers.find((m) => m.id === bareUsername(user).toLowerCase());
    if (mock) {
      const h = (s: string) => createHash('sha256').update(s).digest();
      if (!timingSafeEqual(h(password), h(mock.password))) throw new AuthError(401, BAD_LOGIN);
      return { username: mock.id, email: `${mock.id}@example.invalid`, name: mock.name || mock.id, groups: [], mockRole: mock.role };
    }
    if (this.l.mockUsers.length && !this.l.url) throw new AuthError(401, BAD_LOGIN);
    const servicePassword = resolveSecret(this.l.servicePasswordEnv, this.env, this.secretsDir);
    if (this.l.serviceDn && servicePassword) return this.viaServiceAccount(user, password, servicePassword);
    const client = this.createClient();
    try {
      try {
        await client.bind(bindName(this.l, user), password);
      } catch (e) {
        throw this.explain(e, bindName(this.l, user));
      }
      let entries: Record<string, unknown>[] = [];
      try {
        const filter = this.l.searchFilter.replace(/\{username\}/g, escapeFilter(bareUsername(user)));
        entries = (await client.search(this.l.baseDn!, { scope: 'sub', filter, attributes: ATTRIBUTES, sizeLimit: 2, timeLimit: 10 })).searchEntries;
      } catch {
        this.log.warn('signed in but the profile search failed; using the bare user ID');
      }
      return this.identityFrom(entries[0] ?? {}, user);
    } finally {
      await close(client);
    }
  }

  private async viaServiceAccount(user: string, password: string, servicePassword: string): Promise<Identity> {
    const searcher = this.createClient();
    let found: Record<string, unknown>[];
    try {
      try {
        await searcher.bind(this.l.serviceDn!, servicePassword);
      } catch {
        this.log.error('directory service account could not sign in', { serviceDn: this.l.serviceDn, hint: 'check PULSE_LDAP_SERVICE_DN and PULSE_LDAP_SERVICE_PASSWORD' });
        throw new AuthError(503, 'The directory could not be used for sign-in right now (service account). Tell the Pulse administrators.');
      }
      const filter = this.l.searchFilter.replace(/\{username\}/g, escapeFilter(bareUsername(user)));
      try {
        found = (await searcher.search(this.l.baseDn!, { scope: 'sub', filter, attributes: ATTRIBUTES, sizeLimit: 2, timeLimit: 10 })).searchEntries;
      } catch (e) {
        if (e instanceof AuthError) throw e;
        this.log.error('directory search failed', { baseDn: this.l.baseDn, hint: 'check PULSE_LDAP_BASE_DN and PULSE_LDAP_SEARCH_FILTER' });
        throw new AuthError(503, 'The directory search failed. Tell the Pulse administrators.');
      }
    } finally {
      await close(searcher);
    }
    if (found.length !== 1) {
      this.log.warn(found.length ? 'several directory entries match; refusing to guess' : 'no directory entry matches', { user: bareUsername(user), matches: found.length });
      throw new AuthError(401, BAD_LOGIN);
    }
    const entry = found[0];
    const dn = String(entry.dn ?? entry.distinguishedName ?? '');
    if (!dn) throw new AuthError(401, BAD_LOGIN);
    const uac = Number(Array.isArray(entry.userAccountControl) ? entry.userAccountControl[0] : entry.userAccountControl);
    if (Number.isFinite(uac) && (uac & 2) === 2) {
      this.log.warn('directory account is disabled', { dn });
      throw new AuthError(401, BAD_LOGIN);
    }
    const person = this.createClient();
    try {
      try {
        await person.bind(dn, password);
      } catch (e) {
        throw this.explain(e, dn);
      }
    } finally {
      await close(person);
    }
    return this.identityFrom(entry, user);
  }
}

function defaultClient(l: LdapSettings): DirectoryClient {
  const ca = l.caFile ? [readFileSync(l.caFile)] : undefined;
  return new Client({ url: l.url!, timeout: l.timeoutMs, connectTimeout: l.timeoutMs, tlsOptions: { rejectUnauthorized: l.tlsVerify, ca } }) as unknown as DirectoryClient;
}

async function close(c: DirectoryClient): Promise<void> {
  try {
    await c.unbind();
  } catch {
    /* already closed */
  }
}
