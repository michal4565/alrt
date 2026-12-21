import { describe, expect, it } from 'vitest';
import { initialCatalog } from '../backend/config/bootstrap.js';
import YAML from 'yaml';
import { readFileSync } from 'node:fs';
import { loadRuntimeCatalog, resolveCatalog, validateCatalog } from '../backend/config/catalog.js';
import { buildEnv, loadSettings, SettingsError } from '../backend/config/settings.js';
import { sampleCatalogDef } from './helpers.js';

const base = () => YAML.parse(readFileSync('backend/mock/catalog.yaml', 'utf8'));
const ref = () => base().checks[0];
const errorsOf = (def: unknown) => validateCatalog(def).issues.filter((i) => i.severity === 'error');

describe('catalog validation (no network)', () => {
  it.each(['uat', 'prod', 'cob'])('accepts an empty inventory for %s with no catalog file', environment => {
    const seed = initialCatalog(loadSettings({ PULSE_MODE: 'production', PULSE_AUTH_MODE: 'proxy', PULSE_PROXY_SECRET: 'test', PULSE_DB_URL: 'postgres://db', PULSE_PUBLIC_URL: 'https://pulse', PULSE_ROLE_ADMIN_GROUPS: 'admins', PULSE_ENVIRONMENT: environment }));
    expect(validateCatalog(seed).catalog).toMatchObject({ environment, checks: [], network: { allowedHosts: [] } });
  });

  it('accepts the local demo catalog and resolves only loopback URLs', () => {
    const env = buildEnv({}, ['backend/mock/local.env']);
    const rc = loadRuntimeCatalog('backend/mock/catalog.yaml', undefined, env, 'local');
    const runnable = rc.checks.filter((c) => c.enabled);
    expect(runnable.every((c) => !c.configError && new URL(c.url!).hostname === '127.0.0.1')).toBe(true);
  });

  it('rejects duplicate ids and duplicate identities', () => {
    const d = base();
    d.checks.push({ ...ref() });
    const errs = errorsOf(d);
    expect(errs.some((e) => e.message.includes('duplicate check id'))).toBe(true);
    const d2 = base();
    d2.checks.push({ ...ref(), id: 'reference-lookup-copy' });
    expect(errorsOf(d2).some((e) => e.message.includes('duplicate identity'))).toBe(true);
  });

  it('allows the same operation on another cluster or the same host for different operations', () => {
    const d = base();
    d.checks.push({ ...ref(), id: 'reference-lookup.cluster-b', cluster: 'cluster-b' });
    expect(errorsOf(d)).toEqual([]);
  });

  it.each([
    ['GraphQL mutation', { request: { ...ref().request, query: 'mutation Do { approve(id: "1") { ok } }' } }, 'mutation operations are not allowed'],
    ['GraphQL subscription', { request: { ...ref().request, query: 'subscription S { events { id } }' } }, 'subscription operations are not allowed'],
    ['anonymous GraphQL query', { request: { ...ref().request, query: '{ applicationDetails { id } }' } }, 'must be named'],
    ['REST POST without review', { request: { type: 'rest', method: 'POST', body: { a: 1 } } }, 'explicit review record'],
    ['literal credential header', { request: { ...ref().request, headers: { Authorization: 'Bearer abc' } } }, 'credentials must come from an authProfile'],
    ['unknown notify group', { notifyGroup: 'nobody' }, 'unknown contact point'],
    ['unknown auth profile', { auth: 'missing' }, 'unknown auth profile'],
    ['interval too short', { schedule: { interval: '1s' } }, 'interval must be between'],
    ['timeout not shorter than interval', { schedule: { interval: '5s' }, timeoutMs: 5000 }, 'must be shorter than the interval'],
    ['latency budget above timeout', { latencyBudgetMs: 9000 }, 'latency budget cannot exceed'],
    ['enabled without importance', { importance: 'unassigned' }, 'enabled checks need an importance'],
    ['disabled without reason', { enabled: false }, 'disabled checks must state why'],
    ['bad duration', { schedule: { interval: 'soon' } }, 'use a duration'],
  ])('rejects %s', (_name, patch, msg) => {
    const d = base();
    d.checks[0] = { ...ref(), ...patch };
    const errs = errorsOf(d);
    expect(errs.map((e) => e.message).join('\n')).toContain(msg);
    expect(errs[0].path).toMatch(/^checks\[reference-lookup\]/);
  });

  it('never falls back when a URL variable is missing, and keeps secrets out of messages', () => {
    const v = validateCatalog(base());
    const rc = resolveCatalog(v.catalog!, { DRIFT_API: '', REFERENCE_CLIENT_ID: 'super-secret-value-123' }, 'production');
    const c = rc.byId.get('reference-lookup')!;
    expect(c.configError).toContain('DRIFT_API is not set');
    expect(c.url).toBeUndefined();
    expect(JSON.stringify(rc.issues)).not.toContain('super-secret-value-123');
  });

  it('refuses unapproved hosts, plain HTTP and embedded credentials in production', () => {
    const v = validateCatalog(base());
    const rc = resolveCatalog(v.catalog!, { DRIFT_API: 'http://api.reference.example.com/graphql', CHG_SNOW_API: 'https://evil.example.net/api', PROJECT_OPENSERVICE_URL: 'https://u:p@x.apps.uat.example.internal' }, 'production');
    expect(rc.byId.get('reference-lookup')!.configError).toContain('plain HTTP');
    expect(rc.byId.get('change-validation-lookup')!.configError).toContain('not in network.allowedHosts');
    expect(rc.byId.get('openservice-availability')!.configError).toContain('credentials');
  });

  it('local mode refuses any non-loopback target even if configured', () => {
    const v = validateCatalog(sampleCatalogDef());
    const rc = resolveCatalog(v.catalog!, { DRIFT_API: 'https://api.reference.example.com/graphql' }, 'local');
    expect(rc.byId.get('reference-lookup')!.configError).toContain('only contacts loopback');
  });

  it('preserves inventory tags without assigning a priority', () => {
    const v = validateCatalog(base());
    const pub = v.catalog!.checks.find((c) => c.id === 'approval-message-publisher')!;
    expect(pub.tags).toEqual(['Required']);
    expect(pub.importance).toBe('unassigned');
    expect(pub.enabled).toBe(false);
  });

  it('reports overlay references to unknown checks', () => {
    expect(() => loadRuntimeCatalog('backend/mock/catalog.yaml', 'test/fixtures/bad-overlay.yaml', {}, 'production')).toThrow(/overlay refers to a check id/);
  });
});

describe('settings', () => {
  it('fails closed in production without authentication', () => {
    expect(() => loadSettings({ PULSE_MODE: 'production', PULSE_DB_URL: 'postgres://x', PULSE_PUBLIC_URL: 'https://p' })).toThrow(SettingsError);
    expect(() => loadSettings({ PULSE_MODE: 'production', PULSE_AUTH_MODE: 'local', PULSE_DB_URL: 'postgres://x', PULSE_PUBLIC_URL: 'https://p' })).toThrow(/proxy or oidc/);
    expect(() => loadSettings({ PULSE_MODE: 'production', PULSE_AUTH_MODE: 'proxy', PULSE_DB_URL: 'postgres://x', PULSE_PUBLIC_URL: 'https://p', PULSE_ROLE_VIEWER_GROUPS: 'v' })).toThrow(/PULSE_PROXY_SECRET/);
    expect(() => loadSettings({ NODE_ENV: 'production' })).toThrow(SettingsError);
  });
  it('requires PostgreSQL and a real transport in production', () => {
    const ok = { PULSE_MODE: 'production', PULSE_AUTH_MODE: 'proxy', PULSE_PROXY_SECRET: 's', PULSE_ROLE_VIEWER_GROUPS: 'v', PULSE_PUBLIC_URL: 'https://p' };
    expect(() => loadSettings(ok)).toThrow(/PostgreSQL server is required in production.*PULSE_DATABASE=off/s);
    expect(loadSettings({ ...ok, PULSE_DATABASE: 'off' }).sync.enabled).toBe(false); // volume only, by explicit choice
    expect(() => loadSettings({ ...ok, PULSE_DB_URL: 'postgres://x', PULSE_MAIL_TRANSPORTS: 'capture' })).toThrow(/local demo only/);
    expect(loadSettings({ ...ok, PULSE_DB_URL: 'postgres://x' }).demoControls).toBe(false);
  });
});

describe('workstation and directory sign-in', () => {
  it('uses loopback only and supports testing each role without LDAP', () => {
    const env = buildEnv({ PULSE_MODE: 'local' }, ['backend/mock/local.env']);
    expect(loadSettings(env).auth.mode).toBe('local');
    for (const [name, role] of Object.entries({ reader: 'viewer', editor: 'operator', admin: 'admin' })) {
      expect(loadSettings({ ...env, PULSE_LOCAL_ROLE: name }).auth.localRole).toBe(role);
    }
    expect(() => loadSettings({ ...env, PULSE_HOST: '0.0.0.0' })).toThrow(/loopback/);
    expect(() => loadSettings({ ...env, PULSE_AUTH_MODE: 'ldap' })).toThrow(/PULSE_LDAP_URL/);
  });

  it('reads directory settings from PULSE_ names only', () => {
    const base = {
      PULSE_MODE: 'production', PULSE_ENVIRONMENT: 'prod', DATABASE_URL: 'postgres://db/pulse',
      PULSE_PUBLIC_URL: 'https://pulse', NOTIFICATION_MAIL_URL: 'https://mail.example',
    };
    const s = loadSettings({
      ...base, PULSE_LDAP_URL: 'ldaps://dc.example', PULSE_LDAP_BASE_DN: 'DC=corp',
      PULSE_LDAP_DOMAIN_SUFFIX: 'example', PULSE_ADMINS: 'opslead', PULSE_ROLE_OPERATOR_GROUPS: 'on-call',
    });
    expect(s.auth.mode).toBe('ldap');
    expect(s.auth.ldap.defaultRole).toBe('viewer');
    expect(s.auth.operatorGroups).toEqual(['on-call']);
    expect(s.mail.transports).toEqual(['api']);
    // Names from other applications are ignored, so production refuses to start without PULSE_ ones.
    expect(() => loadSettings({ ...base, VTM_AUTH_MODE: 'ldap', VTM_LDAP_URL: 'ldaps://dc.example', VTM_ADMINS: 'opslead' })).toThrow(/PULSE_AUTH_MODE/);
  });
});
