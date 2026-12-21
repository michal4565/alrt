import { describe, expect, it } from 'vitest';
import { databaseUrl, loadSettings, type DatabaseSettings } from '../backend/config/settings.js';
import { openEmbeddedPostgres } from '../backend/db/db.js';
import { migrate } from '../backend/db/migrations.js';
import { resolveTls, verifyMode } from '../backend/db/pgSsl.js';
import { bodyFor, type IncidentView } from '../backend/notify/templates.js';

const prod = {
  PULSE_MODE: 'production', PULSE_ENVIRONMENT: 'prod', PULSE_AUTH_MODE: 'ldap',
  PULSE_LDAP_URL: 'ldaps://dc.example', PULSE_LDAP_BASE_DN: 'DC=corp', PULSE_LDAP_DOMAIN_SUFFIX: 'corp.example',
  PULSE_ADMINS: 'opslead', NOTIFICATION_MAIL_URL: 'https://mail.example',
};
const db = (over: Partial<DatabaseSettings> = {}): DatabaseSettings => ({ sslMode: '', sslCheckIdentity: true, sslVerify: 'auto', ...over });

describe('PostgreSQL settings from POSTGRES_* names', () => {
  it('builds the connection address without the password', () => {
    expect(databaseUrl({ POSTGRES_HOSTNAME: 'db.corp', POSTGRES_PORT: '1524', POSTGRES_DATABASE: 'orion_dev', POSTGRES_USER: 'app_user', POSTGRES_PASSWORD: 'never-in-url' }))
      .toBe('postgres://app_user@db.corp:1524/orion_dev');
    expect(databaseUrl({ PULSE_DB_URL: 'postgres://x/y', POSTGRES_HOSTNAME: 'ignored' })).toBe('postgres://x/y');
    expect(databaseUrl({})).toBeUndefined();
  });

  it('starts in production with POSTGRES_* settings and no public URL', () => {
    const s = loadSettings({
      ...prod, POSTGRES_HOSTNAME: 'db.corp', POSTGRES_PORT: '1524', POSTGRES_DATABASE: 'orion_dev', POSTGRES_USER: 'app_user',
      POSTGRES_SCHEMA: 'orion_pulse', DATABASE_SSL: 'no-verify', POSTGRES_SSL_CHECK_IDENTITY: 'false', POSTGRES_SSL_VERIFY: 'false',
    });
    expect(s.dbUrl).toBe('postgres://app_user@db.corp:1524/orion_dev');
    expect(s.database).toMatchObject({ schema: 'orion_pulse', sslMode: 'no-verify', sslCheckIdentity: false, sslVerify: 'false' });
    expect(s.publicUrl).toBe('');
    expect(() => loadSettings(prod)).toThrow(/POSTGRES_HOSTNAME/);
    expect(() => loadSettings({ ...prod, POSTGRES_HOSTNAME: 'db', POSTGRES_SCHEMA: 'bad-name;drop' })).toThrow(/POSTGRES_SCHEMA/);
  });

  it('chooses TLS options the same way as the other internal applications', async () => {
    const never = async () => { throw new Error('should not probe'); };
    expect(verifyMode('strict')).toBe('true');
    expect(verifyMode('off')).toBe('false');
    expect(verifyMode(undefined)).toBe('auto');
    expect((await resolveTls(db(), undefined, never)).ssl).toBeUndefined();
    const nv = await resolveTls(db({ sslMode: 'no-verify' }), undefined, never);
    expect(nv).toMatchObject({ verified: false, reason: 'DATABASE_SSL=no-verify', ssl: { rejectUnauthorized: false } });
    expect((await resolveTls(db({ sslMode: 'require', sslVerify: 'true' }), undefined, never)).ssl?.rejectUnauthorized).toBe(true);
    // auto: an untrusted certificate falls back to TLS without checks, other errors keep verification on.
    const untrusted = await resolveTls(db({ sslMode: 'require' }), undefined, async () => { throw Object.assign(new Error('self-signed certificate in certificate chain'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }); });
    expect(untrusted).toMatchObject({ verified: false, ssl: { rejectUnauthorized: false } });
    const refused = await resolveTls(db({ sslMode: 'require' }), undefined, async () => { throw new Error('connect ECONNREFUSED'); });
    expect(refused).toMatchObject({ verified: true, ssl: { rejectUnauthorized: true } });
    const noIdentity = await resolveTls(db({ sslMode: 'require', sslVerify: 'true', sslCheckIdentity: false }), undefined, never);
    expect(typeof noIdentity.ssl?.checkServerIdentity).toBe('function');
  });

  it('refuses a schema that holds another application\'s tables', async () => {
    const foreign = await openEmbeddedPostgres();
    await foreign.exec('CREATE TABLE vtm_files (id TEXT PRIMARY KEY)');
    await expect(migrate(foreign)).rejects.toThrow(/another application.*vtm_files.*POSTGRES_SCHEMA/s);
    await foreign.close();

    const own = await openEmbeddedPostgres();
    expect((await migrate(own)).length).toBeGreaterThan(0);
    expect(await migrate(own)).toEqual([]); // a schema Pulse created is accepted on every later start
    await own.close();
  });

  it('alert emails leave out the dashboard link when no public URL is set', () => {
    const inc = {
      id: 'INC-1', kind: 'down', state: 'open', importance: 'high', environment: 'prod', cluster: 'c', service: 'S', operation: 'O',
      first_failure_at: 0, opened_at: 0, last_failure_at: 0, last_success_before: null, resolved_at: null, acknowledged_at: null,
      acknowledged_by: null, reason_code: null, reason_class: null, detail: null, expected: null, observed: null, failed_checks: 2,
    } as IncidentView;
    expect(bodyFor('open', inc, undefined, { now: 0, publicUrl: '', groups: [], owner: 't' })).not.toMatch(/Dashboard:/);
    expect(bodyFor('open', inc, undefined, { now: 0, publicUrl: 'https://pulse', groups: [], owner: 't' })).toMatch(/Dashboard:\s+https:\/\/pulse\/#\/incidents\/INC-1/);
  });
});
