import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseEnvFile } from '../backend/config/settings.js';
import { MOCK_SECRETS } from '../backend/mock/mockServer.js';
import { runProbe } from '../backend/probe/probe.js';
import { createPulse } from '../backend/pulse.js';
import { FakeClock } from '../backend/util/clock.js';
import { createLogger } from '../backend/util/log.js';
import { FakeTransport, freshDb, harness, serve, referenceCatalogDef, sampleCatalogDef, T, tempDir, type Harness } from './helpers.js';
import { join } from 'node:path';


const SENSITIVE_VALUES = ['pat.sensitive@example.com', 'CC-SENSITIVE-4471', 'tok_live_SENSITIVE_8822', ...Object.values(MOCK_SECRETS)];

async function dumpDb(h: Harness): Promise<string> {
  const tables = ['check_results', 'check_state', 'incidents', 'incident_events', 'notification_jobs', 'delivery_attempts', 'audit_events', 'monitoring_faults', 'schedule_gaps', 'config_revisions', 'hourly_aggregates', 'kv'];
  let out = '';
  for (const t of tables) out += JSON.stringify(await h.db.all(`SELECT * FROM ${t}`));
  return out;
}

describe('data protection', () => {
  let h: Harness;
  afterEach(async () => {
    await h?.close();
    h = undefined as unknown as Harness;
  });

  it('fake secrets and sensitive response fields never reach logs, storage, API, CSV or mail', async () => {
    h = await harness({ catalog: () => sampleCatalogDef(), start: T('09:00:00') });
    const modes = ['healthy', 'graphqlErrors', 'http500', 'unauthorized', 'wrongFixture', 'malformed', 'redirect'] as const;
    let t = T('09:00:00');
    for (const m of modes) {
      for (const target of ['reference', 'change-reference', 'change-validation', 'approval-status', 'resource-quotas'] as const) h.mock.setMode(target, m);
      for (let i = 0; i < 4; i++, t += 10_000) {
        await h.tickAt(t);
        await h.pulse.worker.drain(t);
      }
    }
    h.mock.resetAll();
    for (let i = 0; i < 6; i++, t += 10_000) {
      await h.tickAt(t);
      await h.pulse.worker.drain(t);
    }
    await h.pulse.worker.drain(h.clock.now());
    expect(h.mail.sent.length).toBeGreaterThan(0);
    expect(Number((await h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM incidents'))!.n)).toBeGreaterThan(0);

    const api = await serve(h.pulse.app);
    const bodies: string[] = [];
    try {
      for (const p of ['/api/v1/summary', '/api/v1/checks', '/api/v1/checks/reference-lookup', '/api/v1/checks/reference-lookup/results', '/api/v1/incidents', '/api/v1/notifications', '/api/v1/config', '/api/v1/audit', '/api/v1/faults']) {
        const r = await fetch(api.base + p);
        expect(r.status, p).toBe(200);
        bodies.push(await r.text());
      }
      const incs = JSON.parse(bodies[4]).items as { id: string }[];
      for (const i of incs) bodies.push(await (await fetch(`${api.base}/api/v1/incidents/${i.id}`)).text());
      bodies.push(await (await fetch(`${api.base}/api/v1/export/results.csv?from=2026-12-20T00:00:00Z&to=2026-12-21T00:00:00Z`)).text());
      bodies.push(await (await fetch(`${api.base}/api/v1/export/incidents.csv?from=2026-12-20T00:00:00Z&to=2026-12-21T00:00:00Z`)).text());
    } finally {
      await api.close();
    }
    const haystacks = { logs: h.logs.join('\n'), db: await dumpDb(h), api: bodies.join('\n'), mail: JSON.stringify(h.mail.sent) };
    for (const [where, text] of Object.entries(haystacks)) {
      for (const v of SENSITIVE_VALUES) expect(text.includes(v), `${v} leaked into ${where}`).toBe(false);
      expect(text, where).not.toMatch(/requestId=SYNTH|namespace=pulse-synthetic/); // query strings never stored
    }
    expect(haystacks.api).toContain('GRAPHQL_ERRORS');
  });

  it('the local demo never contacts enterprise endpoints', async () => {
    const env = parseEnvFile(readFileSync('backend/mock/local.env', 'utf8'));
    for (const [k, v] of Object.entries(env)) if (/^https?:/.test(v)) expect(new URL(v).hostname, k).toBe('127.0.0.1');
    // Even a developer shell pointing at a real host is refused before any socket or DNS lookup.
    h = await harness({ catalog: () => sampleCatalogDef(), start: T('09:00:00'), env: { DRIFT_API: 'https://api.reference.example.com/graphql', CHANGE_TOKEN_URL: 'https://sso.example.com/token' } });
    let lookups = 0;
    h.pulse.probe.lookup = ((...args: unknown[]) => {
      lookups++;
      (args[2] as (e: Error) => void)(new Error('blocked'));
    }) as never;
    expect(h.pulse.catalog.byId.get('reference-lookup')!.configError).toContain('only contacts loopback');
    expect(h.pulse.catalog.byId.get('change-reference-lookup')!.configError).toContain('only contacts loopback');
    const forced = { ...h.pulse.catalog.byId.get('openservice-availability')!, url: 'https://openservice.apps.prod.example.internal/healthz' };
    const r = await runProbe(forced, h.pulse.probe, 'x');
    expect(r.reasonCode).toBe('HOST_NOT_ALLOWED');
    for (let t = T('09:00:00'); t <= T('09:01:00'); t += 10_000) await h.tickAt(t);
    expect(lookups).toBe(0);
    expect(await h.db.all("SELECT check_id FROM monitoring_faults WHERE kind = 'config_error' ORDER BY check_id")).toEqual([{ check_id: 'change-reference-lookup' }, { check_id: 'reference-lookup' }]);
  });
});

describe('authorization', () => {
  let h: Harness;
  afterEach(async () => {
    await h?.close();
    h = undefined as unknown as Harness;
  });

  it('viewers can read but cannot acknowledge, silence, run checks or read audit', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('08:59:00'), settings: { PULSE_LOCAL_ROLE: 'viewer' } });
    await h.tickAt(T('08:59:30'));
    h.mock.setMode('reference', 'http503');
    await h.tickAt(T('09:00:00'));
    await h.tickAt(T('09:00:30'));
    const inc = (await h.db.get<{ id: string }>('SELECT id FROM incidents'))!;
    const api = await serve(h.pulse.app);
    try {
      const post = (p: string, body: unknown) => fetch(api.base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect((await fetch(`${api.base}/api/v1/summary`)).status).toBe(200);
      expect((await post(`/api/v1/incidents/${inc.id}/ack`, {})).status).toBe(403);
      expect((await post('/api/v1/suppressions', { kind: 'silence', selector: { checkIds: ['reference-lookup'] }, reason: 'testing' })).status).toBe(403);
      expect((await post('/api/v1/checks/reference-lookup/run', {})).status).toBe(403);
      expect((await post('/api/v1/demo/targets/reference', { mode: 'healthy' })).status).toBe(403);
      expect((await fetch(`${api.base}/api/v1/audit`)).status).toBe(403);
    } finally {
      await api.close();
    }
  });

  it('operators acknowledge and silence with audit records; manual runs are rate limited and kept separate', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('08:59:00'), settings: { PULSE_LOCAL_ROLE: 'admin' } });
    await h.tickAt(T('08:59:30'));
    h.mock.setMode('reference', 'http503');
    await h.tickAt(T('09:00:00'));
    await h.tickAt(T('09:00:30'));
    const inc = (await h.db.get<{ id: string }>('SELECT id FROM incidents'))!;
    const api = await serve(h.pulse.app);
    try {
      const post = (p: string, body: unknown) => fetch(api.base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect((await post(`/api/v1/incidents/${inc.id}/ack`, { note: 'on it' })).status).toBe(200);
      const s = await post('/api/v1/suppressions', { kind: 'silence', selector: { checkIds: ['reference-lookup'] }, reason: 'vendor maintenance', durationMinutes: 30 });
      expect(s.status).toBe(201);
      expect((await post('/api/v1/suppressions', { kind: 'silence', selector: {}, reason: 'everything' })).status).toBe(400);
      const run1 = await post('/api/v1/checks/reference-lookup/run', {});
      expect(run1.status).toBe(200);
      expect((await post('/api/v1/checks/reference-lookup/run', {})).status).toBe(429);
      const audit = (await (await fetch(`${api.base}/api/v1/audit`)).json()) as { items: { action: string; actor: string }[] };
      expect(audit.items.map((a) => a.action)).toEqual(expect.arrayContaining(['incident.acknowledge', 'suppression.create', 'check.manual_run']));
      expect(audit.items.filter((a) => a.action !== 'config.seed').every((a) => a.actor === 'local-demo')).toBe(true);
    } finally {
      await api.close();
    }
    // manual result does not change scheduled counters or availability
    expect((await h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM check_results WHERE kind = 'manual'"))!.n).toBe(1);
    expect((await h.db.get<{ consecutive_failures: number }>('SELECT consecutive_failures FROM check_state'))!.consecutive_failures).toBe(2);
  });

  it('production fails closed: no identity -> 401, no role -> 403, demo controls absent', async () => {
    const tmp = tempDir();
    const env = { PULSE_PROXY_SECRET: 'proxy-shared-secret-1', PULSE_METRICS_TOKEN: 'm' };
    const { loadSettings } = await import('../backend/config/settings.js');
    const settings = loadSettings({
      PULSE_MODE: 'production',
      PULSE_AUTH_MODE: 'proxy',
      PULSE_PROXY_SECRET: 'proxy-shared-secret-1',
      PULSE_ROLE_VIEWER_GROUPS: 'pulse-viewers',
      PULSE_ROLE_OPERATOR_GROUPS: 'pulse-operators',
      PULSE_DB_URL: 'postgres://pulse@db.example.invalid/pulse',
      PULSE_PUBLIC_URL: 'https://pulse.example.invalid',
    });
    const db = await freshDb();
    const seed = () => ({ ...referenceCatalogDef(), network: { allowedHosts: ['api.reference.example.com'] } });
    const pulse = await createPulse({ settings, env: { ...env, DRIFT_API: 'https://api.reference.example.com/graphql', REFERENCE_CLIENT_ID: 'x' }, db, clock: new FakeClock(T('09:00:00')), seed, transports: [new FakeTransport()], log: createLogger({ sink: () => undefined }), instanceId: 'prod-test' });
    const api = await serve(pulse.app);
    try {
      expect((await fetch(`${api.base}/healthz`)).status).toBe(200);
      expect((await fetch(`${api.base}/healthz/scheduler`)).status).toBe(503); // no tick yet: an external observer sees it
      await pulse.scheduler.tick();
      expect((await fetch(`${api.base}/healthz/scheduler`)).status).toBe(200);
      expect((await fetch(`${api.base}/api/v1/summary`)).status).toBe(401);
      expect((await fetch(`${api.base}/api/v1/summary`, { headers: { 'x-forwarded-user': 'alice', 'x-forwarded-groups': 'pulse-viewers' } })).status).toBe(401);
      const hdr = (groups: string) => ({ 'x-forwarded-user': 'alice', 'x-forwarded-groups': groups, 'x-pulse-proxy-secret': 'proxy-shared-secret-1' });
      expect((await fetch(`${api.base}/api/v1/summary`, { headers: hdr('other') })).status).toBe(403);
      expect((await fetch(`${api.base}/api/v1/summary`, { headers: hdr('pulse-viewers') })).status).toBe(200);
      expect((await fetch(`${api.base}/api/v1/demo/targets`, { headers: hdr('pulse-operators') })).status).toBe(404);
      expect((await fetch(`${api.base}/metrics`)).status).toBe(401);
      const me = await (await fetch(`${api.base}/api/v1/me`, { headers: hdr('pulse-operators') })).json();
      expect(me).toMatchObject({ actor: 'alice', role: 'operator', demoControls: false });
    } finally {
      await api.close();
      await pulse.stop();
      await db.close();
      tmp.cleanup();
    }
  });
});

describe('durability', () => {
  let h: Harness;
  afterEach(async () => {
    await h?.close();
    h = undefined as unknown as Harness;
  });

  it('prevents duplicate runs across two instances sharing a database', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('09:00:00') });
    const second = await createPulse({
      settings: h.settings,
      env: h.env,
      db: h.db,
      clock: h.clock,
      seed: () => referenceCatalogDef(),
      transports: [new FakeTransport()],
      log: createLogger({ sink: () => undefined }),
      mock: h.mock,
      instanceId: 'test-b',
    });
    for (let t = T('09:00:00'); t <= T('09:02:00'); t += 30_000) {
      h.clock.set(t);
      await Promise.all([h.pulse.scheduler.tick(), second.scheduler.tick()]);
    }
    expect(h.pulse.scheduler.leader).toBe(true);
    expect(second.scheduler.leader).toBe(false);
    const slots = await h.db.all<{ scheduled_at: number; n: number }>("SELECT scheduled_at, COUNT(*) AS n FROM check_results WHERE kind='scheduled' GROUP BY scheduled_at");
    expect(slots.length).toBe(5);
    expect(slots.every((s) => Number(s.n) === 1)).toBe(true);
    // Even a direct second write for the same slot is ignored.
    const check = h.pulse.catalog.byId.get('reference-lookup')!;
    const dup = await second.incidents.record({ check, kind: 'scheduled', scheduledAt: slots[0].scheduled_at, startedAt: 0, completedAt: T('09:02:00'), result: { outcome: 'fail', reasonCode: 'HTTP_STATUS', reasonClass: 'availability', httpStatus: 500, durationMs: 5, detail: 'x', observed: 'x', attempts: 1 }, correlationId: 'c', inMaintenance: false });
    expect(dup.duplicate).toBe(true);
    // After the leader stops, the standby takes over once the lease expires.
    await h.pulse.scheduler.stop();
    h.clock.advance(1000);
    await second.scheduler.tick();
    expect(second.scheduler.leader).toBe(true);
    await second.stop();
  });

  it('retention aggregates before cleanup and keeps unresolved incidents', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('09:00:00') });
    const now = T('09:00:00');
    const DAY = 86_400_000;
    const old = now - 40 * DAY;
    for (let i = 0; i < 4; i++) {
      await h.db.run("INSERT INTO check_results (id, check_id, kind, scheduled_at, started_at, duration_ms, outcome, reason_code, correlation_id, revision_id) VALUES (?, 'reference-lookup', 'scheduled', ?, ?, ?, ?, 'OK', 'c', 'r')", [`old${i}`, old + i * 30_000, old, 100 + i, i === 3 ? 'fail' : 'ok']);
    }
    await h.db.run("INSERT INTO check_results (id, check_id, kind, scheduled_at, started_at, duration_ms, outcome, reason_code, correlation_id, revision_id) VALUES ('new1', 'reference-lookup', 'scheduled', ?, ?, 90, 'ok', 'OK', 'c', 'r')", [now - DAY, now - DAY]);
    const inc = (id: string, state: string, at: number) =>
      h.db.run("INSERT INTO incidents (id, check_id, environment, cluster, service, operation, importance, kind, state, first_failure_at, opened_at, resolved_at, revision_id, updated_at) VALUES (?, 'reference-lookup', 'prod', 'shared', 's', 'o', 'critical', 'down', ?, ?, ?, ?, 'r', ?)", [id, state, at, at, state === 'resolved' ? at + 1000 : null, at]);
    await inc('INC-OLD-RESOLVED', 'resolved', now - 400 * DAY);
    await inc('INC-OLD-OPEN', 'open', now - 400 * DAY);
    await h.db.run("INSERT INTO kv (k, v, updated_at) VALUES ('aggregated_until', ?, 0)", [String(old - 3_600_000)]);
    const out = await h.pulse.retention.run(now);
    expect(out.results).toBe(4);
    const agg = (await h.db.get<Record<string, number>>('SELECT * FROM hourly_aggregates WHERE check_id = ?', ['reference-lookup']))!;
    expect(agg, JSON.stringify(agg)).toMatchObject({ completed: 4, valid: 3, failed: 1 });
    expect((await h.db.all<{ id: string }>('SELECT id FROM check_results')).map((r) => r.id)).toEqual(['new1']);
    expect((await h.db.all<{ id: string }>('SELECT id FROM incidents')).map((r) => r.id)).toEqual(['INC-OLD-OPEN']);
  });
});
