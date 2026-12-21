import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { DirectoryClient } from '../backend/auth/ldap.js';
import { escapeFilter, groupKey } from '../backend/auth/ldap.js';
import { harness, referenceCatalogDef, sampleCatalogDef, T, type Harness } from './helpers.js';

/** A small HTTP client that keeps the session cookie, like a browser. */
async function browser(app: http.RequestListener) {
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown, opts: { csrf?: boolean } = {}) => {
    const headers: Record<string, string> = {};
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (opts.csrf !== false) headers['x-pulse-request'] = '1';
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) {
      const v = /pulse_session=([^;]*)/.exec(set)?.[1] ?? '';
      cookie = v ? `pulse_session=${v}` : '';
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, json, setCookie: set };
  };
  return { call, base, forget: () => (cookie = ''), close: () => new Promise<void>((r) => server.close(() => r())) };
}

const DEMO_USERS = 'admin:admin-pass-1:admin:Ada Admin,ops:ops-pass-1:operator:Otto Ops,view:view-pass-1:viewer:Vera View';

describe('sign-in with demo directory accounts', () => {
  let h: Harness;
  afterEach(async () => {
    await h?.close();
    h = undefined as unknown as Harness;
  });

  it('signs in, enforces roles and the request header, locks out after five wrong passwords, signs out', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('09:00:00'), settings: { PULSE_AUTH_MODE: 'ldap', PULSE_LDAP_MOCK_USERS: DEMO_USERS } });
    const b = await browser(h.pulse.app);
    try {
      const s0 = await b.call('GET', '/api/v1/auth/session');
      expect(s0.json).toMatchObject({ mode: 'ldap', signInRequired: true, authenticated: false });
      expect(s0.json.demoAccounts.map((d: { id: string }) => d.id)).toEqual(['admin', 'ops', 'view']);
      expect((await b.call('GET', '/api/v1/summary')).status).toBe(401);

      expect((await b.call('POST', '/api/v1/auth/login', { username: 'view', password: 'nope' })).json.error).toBe('Invalid user ID or password.');
      const ok = await b.call('POST', '/api/v1/auth/login', { username: 'view', password: 'view-pass-1' });
      expect(ok.status).toBe(200);
      expect(ok.setCookie).toMatch(/HttpOnly/);
      expect(ok.setCookie).toMatch(/SameSite=Lax/);
      expect((await b.call('GET', '/api/v1/me')).json).toMatchObject({ actor: 'view', role: 'viewer', name: 'Vera View' });
      expect((await b.call('GET', '/api/v1/summary')).status).toBe(200);
      expect((await b.call('POST', '/api/v1/demo/reset', {})).status).toBe(403); // viewer
      expect((await b.call('GET', '/api/v1/users')).status).toBe(403);
      await b.call('POST', '/api/v1/auth/logout', {});
      expect((await b.call('GET', '/api/v1/summary')).status).toBe(401);

      await b.call('POST', '/api/v1/auth/login', { username: 'ops', password: 'ops-pass-1' });
      expect((await b.call('POST', '/api/v1/demo/reset', {}, { csrf: false })).status).toBe(403); // no request header: refused
      expect((await b.call('POST', '/api/v1/demo/reset', {})).status).toBe(200);

      b.forget();
      for (let i = 0; i < 5; i++) expect((await b.call('POST', '/api/v1/auth/login', { username: 'admin', password: 'wrong' })).status).toBe(401);
      const locked = await b.call('POST', '/api/v1/auth/login', { username: 'admin', password: 'admin-pass-1' });
      expect(locked.status).toBe(429);
      h.clock.set(T('09:11:00'));
      expect((await b.call('POST', '/api/v1/auth/login', { username: 'admin', password: 'admin-pass-1' })).status).toBe(200);

      const audit = await h.db.all<{ action: string; actor: string }>("SELECT action, actor FROM audit_events WHERE action LIKE 'auth.%' ORDER BY at");
      expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['auth.failed', 'auth.login', 'auth.logout']));
      expect(JSON.stringify(audit)).not.toContain('pass-1');
    } finally {
      await b.close();
    }
  });

  it('sessions end when idle, when access is turned off, and when an administrator changes the role', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('09:00:00'), settings: { PULSE_AUTH_MODE: 'ldap', PULSE_LDAP_MOCK_USERS: DEMO_USERS, PULSE_IDLE_MINUTES: '30' } });
    const admin = await browser(h.pulse.app);
    const ops = await browser(h.pulse.app);
    try {
      await admin.call('POST', '/api/v1/auth/login', { username: 'admin', password: 'admin-pass-1' });
      await ops.call('POST', '/api/v1/auth/login', { username: 'ops', password: 'ops-pass-1' });
      const list = await admin.call('GET', '/api/v1/users');
      expect(list.json.items.map((u: { username: string; role: string }) => `${u.username}:${u.role}`).sort()).toEqual(['admin:admin', 'ops:operator']);
      expect(list.json.sessions).toHaveLength(2);

      expect((await admin.call('PATCH', '/api/v1/users/admin', { roleOverride: 'viewer' })).status).toBe(400); // not yourself
      expect((await admin.call('PATCH', '/api/v1/users/admin', { disabled: true })).status).toBe(400);
      const upd = await admin.call('PATCH', '/api/v1/users/ops', { disabled: true });
      expect(upd.json).toMatchObject({ username: 'ops', disabled: true, role: null });
      expect((await ops.call('GET', '/api/v1/summary')).status).toBe(401);
      expect((await ops.call('POST', '/api/v1/auth/login', { username: 'ops', password: 'ops-pass-1' })).status).toBe(403);
      await admin.call('PATCH', '/api/v1/users/ops', { disabled: false });

      // Add someone ahead of their first sign-in, then remove them.
      const added = await admin.call('POST', '/api/v1/users', { username: 'new.person', email: 'new.person@example.invalid', role: 'operator', note: 'joins on-call next week' });
      expect(added.status).toBe(201);
      expect((await admin.call('POST', '/api/v1/users', { username: 'new.person', role: 'viewer' })).status).toBe(409);
      expect((await admin.call('POST', '/api/v1/users', { username: 'x', role: 'root' })).status).toBe(400);
      expect((await admin.call('DELETE', '/api/v1/users/new.person')).status).toBe(200);

      h.clock.set(T('09:31:00'));
      expect((await admin.call('GET', '/api/v1/summary')).status).toBe(401); // idle for 31 minutes
      const ended = await h.db.all<{ end_reason: string }>('SELECT end_reason FROM sessions WHERE ended_at IS NOT NULL');
      expect(ended.map((e) => e.end_reason)).toEqual(expect.arrayContaining(['access changed', 'idle']));
    } finally {
      await admin.close();
      await ops.close();
    }
  });
});

describe('directory sign-in through a service account', () => {
  let h: Harness;
  afterEach(async () => {
    await h?.close();
    h = undefined as unknown as Harness;
  });

  const people: Record<string, { dn: string; password: string; attrs: Record<string, unknown> }> = {
    jdoe: { dn: 'CN=John Doe,OU=People,DC=corp,DC=example', password: 'right', attrs: { sAMAccountName: 'jdoe', displayName: 'John Doe', mail: 'John.Doe@corp.example', memberOf: ['CN=Pulse-Operators,OU=Groups,DC=corp,DC=example', 'CN=Other,OU=Groups,DC=corp,DC=example'], userAccountControl: '512' } },
    gone: { dn: 'CN=Gone,OU=People,DC=corp,DC=example', password: 'right', attrs: { sAMAccountName: 'gone', memberOf: ['CN=Pulse-Admins,OU=Groups,DC=corp,DC=example'], userAccountControl: '514' } },
    nogroup: { dn: 'CN=No Group,OU=People,DC=corp,DC=example', password: 'right', attrs: { sAMAccountName: 'nogroup', memberOf: [] } },
  };
  const filters: string[] = [];
  const fake = (): DirectoryClient => ({
    async bind(dn, password) {
      if (dn === 'CN=svc-pulse,OU=Service,DC=corp,DC=example' && password === 'svc-secret') return;
      const p = Object.values(people).find((x) => x.dn === dn);
      if (!p || p.password !== password) throw Object.assign(new Error('80090308: LdapErr: DSID-0C09044E, comment: AcceptSecurityContext error, data 52e, v4563'), { name: 'InvalidCredentialsError', code: 49 });
    },
    async search(_base, opts) {
      filters.push(opts.filter);
      const id = /sAMAccountName=([^)]*)/.exec(opts.filter)?.[1] ?? '';
      const p = people[id];
      return { searchEntries: p ? [{ dn: p.dn, ...p.attrs }] : [] };
    },
    async unbind() {},
  });

  it('finds the person, binds as them, maps groups by CN, refuses disabled accounts and defaults ungrouped users to Reader', async () => {
    h = await harness({
      catalog: () => referenceCatalogDef(),
      start: T('09:00:00'),
      settings: {
        PULSE_AUTH_MODE: 'ldap',
        PULSE_LDAP_URL: 'ldaps://dc.corp.example:636',
        PULSE_LDAP_BASE_DN: 'DC=corp,DC=example',
        PULSE_LDAP_SERVICE_DN: 'CN=svc-pulse,OU=Service,DC=corp,DC=example',
        PULSE_LDAP_SERVICE_PASSWORD: 'svc-secret',
        PULSE_ROLE_OPERATOR_GROUPS: 'pulse-operators',
        PULSE_ROLE_ADMIN_GROUPS: 'CN=Pulse-Admins,OU=Groups,DC=corp,DC=example',
      },
      env: { PULSE_LDAP_SERVICE_PASSWORD: 'svc-secret' },
      directoryClient: fake,
    });
    const b = await browser(h.pulse.app);
    try {
      expect((await b.call('POST', '/api/v1/auth/login', { username: 'jdoe', password: 'wrong' })).status).toBe(401);
      expect((await b.call('POST', '/api/v1/auth/login', { username: 'gone', password: 'right' })).json.error).toBe('Invalid user ID or password.');
      expect((await b.call('POST', '/api/v1/auth/login', { username: 'nogroup', password: 'right' })).json.user.role).toBe('viewer');
      expect((await b.call('GET', '/api/v1/checks')).status).toBe(200);
      expect((await b.call('PUT', '/api/v1/config/monitor/reference-lookup', {})).status).toBe(403);
      expect((await b.call('POST', '/api/v1/checks/reference-lookup/run', {})).status).toBe(403);
      expect((await b.call('POST', '/api/v1/auth/logout', {})).status).toBe(200);
      expect((await b.call('POST', '/api/v1/auth/login', { username: 'jd*)(uid=*', password: 'x' })).status).toBe(400);
      const ok = await b.call('POST', '/api/v1/auth/login', { username: 'CORP\\jdoe', password: 'right' });
      expect(ok.status).toBe(200);
      expect(ok.json.user).toMatchObject({ username: 'jdoe', email: 'john.doe@corp.example', name: 'John Doe', role: 'operator', source: 'ldap' });
      expect(filters.every((f) => f.startsWith('(sAMAccountName='))).toBe(true);
      expect(h.logs.join('\n')).toContain('the password is wrong');
      expect(h.logs.join('\n')).not.toContain('svc-secret');
    } finally {
      await b.close();
    }
  });

  it('escapes filter values and compares groups by common name', () => {
    expect(escapeFilter('a*b(c)\\')).toBe('a\\2ab\\28c\\29\\5c');
    expect(groupKey('CN=Pulse-Admins,OU=Groups,DC=corp')).toBe('pulse-admins');
    expect(groupKey(' Pulse-Admins ')).toBe('pulse-admins');
  });
});

describe('email delivery settings', () => {
  let h: Harness;
  let service: http.Server | undefined;
  afterEach(async () => {
    await h?.close();
    h = undefined as unknown as Harness;
    if (service) await new Promise<void>((r) => service!.close(() => r()));
    service = undefined;
  });

  it('administrators change and test delivery; credentials stay in the environment; viewers cannot change anything', async () => {
    const received: { path: string; auth: string; body: Record<string, unknown> }[] = [];
    service = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        if (req.method === 'POST') received.push({ path: req.url ?? '', auth: req.headers.authorization ?? '', body: JSON.parse(raw) });
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ messageId: 'svc-123' }));
      });
    });
    await new Promise<void>((r) => service!.listen(0, '127.0.0.1', () => r()));
    const port = (service.address() as AddressInfo).port;
    h = await harness({
      catalog: () => referenceCatalogDef(),
      start: T('09:00:00'),
      settings: { PULSE_AUTH_MODE: 'ldap', PULSE_LDAP_MOCK_USERS: DEMO_USERS },
      env: { NOTIFICATION_EMAIL_USERNAME: 'svc-mailer', NOTIFICATION_EMAIL_PASSWORD: 'mailer-secret-77' },
    });
    const admin = await browser(h.pulse.app);
    const viewer = await browser(h.pulse.app);
    try {
      await admin.call('POST', '/api/v1/auth/login', { username: 'admin', password: 'admin-pass-1' });
      await viewer.call('POST', '/api/v1/auth/login', { username: 'view', password: 'view-pass-1' });
      expect((await viewer.call('GET', '/api/v1/mail/settings')).status).toBe(403);
      const templates = {open:{subject:'{importance} {service}',message:'Investigate {incident} on {cluster}.'}};
      const preview = await admin.call('POST','/api/v1/mail/preview',{event:'open',templates});
      expect(preview.json.subject).toBe('CRITICAL Payments API');
      expect(preview.json.body).toContain('Investigate EXAMPLE-42 on central.');
      expect(preview.json.body).toContain('Probe retries');
      expect(received).toHaveLength(0);
      const s0 = await admin.call('GET', '/api/v1/mail/settings');
      expect(s0.json.config.transports).toEqual(['capture']);
      expect(s0.json.secrets).toMatchObject({ apiUser: true, apiPassword: true, names: { apiUser: 'NOTIFICATION_EMAIL_USERNAME' } });
      expect(JSON.stringify(s0.json)).not.toContain('mailer-secret-77');

      const bad = await admin.call('PUT', '/api/v1/mail/settings', { config: { transports: ['api'], api: { url: '' } }, ifVersion: 0 });
      expect(bad.status).toBe(422);
      expect(bad.json.error).toContain('enter the service URL');
      expect((await admin.call('PUT', '/api/v1/mail/settings', { config: { api: { url: 'http://user:pw@127.0.0.1/' } }, ifVersion: 0 })).status).toBe(422);

      const config = { templates, transports: ['api', 'capture'], fromAddress: 'pulse@example.invalid', fromName: 'Orion Pulse', api: { url: `http://127.0.0.1:${port}`, path: '/send-mail/v3', format: 'notification', authType: 'basic', greeting: 'Hello' } };
      const saved = await admin.call('PUT', '/api/v1/mail/settings', { config, ifVersion: 0 });
      expect(saved.status).toBe(200);
      expect(saved.json).toMatchObject({ version: 1, updatedBy: 'admin', problems: [] });
      expect((await viewer.call('PUT', '/api/v1/mail/settings', { config, ifVersion: 1 })).status).toBe(403);
      expect((await admin.call('PUT', '/api/v1/mail/settings', { config, ifVersion: 0 })).status).toBe(409);

      const test = await admin.call('POST', '/api/v1/mail/test', { to: 'oncall@example.invalid; lead@example.invalid' });
      expect(test.json).toMatchObject({ accepted: true, attempts: [{ transport: 'api', accepted: true }] });
      expect(received).toHaveLength(1);
      expect(received[0].path).toBe('/send-mail/v3');
      expect(received[0].auth).toBe(`Basic ${Buffer.from('svc-mailer:mailer-secret-77').toString('base64')}`);
      expect(received[0].body).toMatchObject({ sender: 'pulse@example.invalid', receiver: 'oncall@example.invalid;lead@example.invalid', greeting: 'Hello', isHtml: true });
      expect(String(received[0].body.subject)).toContain('Orion Pulse test message');
      expect(String(received[0].body.emailMessage)).toContain('white-space:pre-wrap');

      expect((await admin.call('POST', '/api/v1/mail/test', { to: 'not-an-address' })).status).toBe(400);
      const verify = await admin.call('POST', '/api/v1/mail/verify', {});
      expect(verify.json.results.find((r: { transport: string }) => r.transport === 'api')).toMatchObject({ ok: true });

      const reset = await admin.call('POST', '/api/v1/mail/settings/reset', {});
      expect(reset.json.version).toBe(0);
      const actions = (await h.db.all<{ action: string }>("SELECT action FROM audit_events WHERE action LIKE 'mail.%'")).map((a) => a.action);
      expect(actions).toEqual(expect.arrayContaining(['mail.settings.update', 'mail.test', 'mail.verify', 'mail.settings.reset']));
    } finally {
      await admin.close();
      await viewer.close();
    }
  });
});

describe('live dashboard, problems and traffic', () => {
  let h: Harness;
  afterEach(async () => {
    await h?.close();
    h = undefined as unknown as Harness;
  });

  it('a failing API shows on the problems feed with its real error; viewers see status and timings only', async () => {
    h = await harness({ catalog: () => sampleCatalogDef(), start: T('09:00:00'), settings: { PULSE_AUTH_MODE: 'ldap', PULSE_LDAP_MOCK_USERS: DEMO_USERS } });
    h.mock.setMode('workspace-cluster-a', 'http500');
    for (let t = T('09:00:00'); t <= T('09:02:00'); t += 10_000) await h.tickAt(t);
    const ops = await browser(h.pulse.app);
    const view = await browser(h.pulse.app);
    try {
      await ops.call('POST', '/api/v1/auth/login', { username: 'ops', password: 'ops-pass-1' });
      await view.call('POST', '/api/v1/auth/login', { username: 'view', password: 'view-pass-1' });
      const p = await ops.call('GET', '/api/v1/problems');
      const item = p.json.items.find((i: { check: { id: string } }) => i.check.id === 'workspace-readiness.cluster-a');
      expect(item.check.status).toBe('down');
      expect(item.incident).toBeTruthy();
      const d = item.lastFailure.diagnostics;
      expect(d.response).toMatchObject({ status: 500, format: 'json' });
      expect(d.response.excerpt).toContain('"error": "internal"');
      expect(d.response.excerpt).not.toContain('tok_live');
      expect(d.timings.totalMs).toBeGreaterThanOrEqual(0);
      expect(d.request).toMatchObject({ method: 'GET' });
      expect(d.request.url).not.toContain('?');

      const v = await view.call('GET', '/api/v1/problems');
      const vd = v.json.items.find((i: { check: { id: string } }) => i.check.id === 'workspace-readiness.cluster-a').lastFailure.diagnostics;
      expect(vd).toMatchObject({ restricted: true, response: { status: 500 } });
      expect(JSON.stringify(vd)).not.toContain('internal');

      const live = await view.call('GET', '/api/v1/dashboard/live?minutes=10&buckets=10');
      expect(live.json.series).toHaveLength(10);
      expect(live.json.series.reduce((s: number, x: { fail: number }) => s + x.fail, 0)).toBeGreaterThan(0);
      expect(live.json.monitors['workspace-readiness.cluster-a'].failRatio).toBe(1);
      expect(live.json.availability).toHaveLength(48);
      const bucket = live.json.series.find((s: { fail: number }) => s.fail);
      const from = Date.parse(bucket.t);
      const range = 'from=' + from + '&to=' + (from + live.json.bucketMs);
      const failures = await view.call('GET', '/api/v1/dashboard/results?filter=failed&' + range);
      expect(failures.json.items).toHaveLength(bucket.fail + bucket.error);
      expect(failures.json.items[0]).toMatchObject({ outcome: 'fail', status: 500 });
      const external = await view.call('GET', '/api/v1/dashboard/results?filter=failed&scope=external&' + range);
      expect(external.json.items.every((r: {scope:string}) => r.scope === 'external')).toBe(true);
      const invalid = await view.call('GET', '/api/v1/dashboard/results?filter=bad&' + range);
      expect(invalid.status).toBe(400);

      const usage = await view.call('GET', '/api/v1/usage?minutes=10&buckets=10');
      expect(usage.json.source).toBe('pulse');
      expect(usage.json.items['workspace-readiness.cluster-a'].errorRatio).toBe(1);
    } finally {
      await ops.close();
      await view.close();
    }
  });

  it('reads real traffic per API from Prometheus when configured', async () => {
    h = await harness({ catalog: () => sampleCatalogDef({ checks: { 'reference-lookup': { usageKey: 'reference' } } }), start: Date.now() });
    // The settings object is read on every request; point it at this harness's mock, which serves demo traffic.
    (h.settings.usage as { prometheusUrl?: string }).prometheusUrl = `http://127.0.0.1:${h.mock.port}/prometheus`;
    const b = await browser(h.pulse.app);
    try {
      const u = await b.call('GET', '/api/v1/usage?minutes=30&buckets=30');
      expect(u.json).toMatchObject({ source: 'prometheus', error: null });
      const ref = u.json.items['reference-lookup'];
      expect(ref).toMatchObject({ mapped: true, key: 'reference' });
      expect(ref.current).toBeGreaterThan(0);
      expect(ref.errorRatio).toBeLessThan(0.05);
      expect(u.json.items['pipeline-launcher']).toMatchObject({ mapped: false, key: null });
    } finally {
      await b.close();
    }
  });
});
