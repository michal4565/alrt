import { afterEach, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { harness, referenceCatalogDef, serve, T, type Harness } from './helpers.js';

/**
 * Managed configuration: monitors, policies, contact points and routing rules live in PostgreSQL
 * and are changed through the API (the dashboard uses the same endpoints).
 */
describe('managed configuration', () => {
  let h: Harness;
  let api: Awaited<ReturnType<typeof serve>>;
  afterEach(async () => {
    await api?.close();
    await h?.close();
    h = undefined as unknown as Harness;
  });

  const start = async (role = 'admin') => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('08:59:00'), settings: { PULSE_LOCAL_ROLE: role } });
    api = await serve(h.pulse.app);
  };

  const workspaceMonitor = (port: number) => ({
    service: 'Workspace Manager',
    operation: 'readiness',
    cluster: 'cluster-a',
    scope: 'internal',
    owner: 'workspace-team',
    consumers: ['dev-spaces-dashboard'],
    importance: 'high',
    verifies: 'health-endpoint',
    notifyGroup: 'portal-oncall',
    enabled: true,
    baseUrl: `http://127.0.0.1:${port}/workspace/cluster-a`,
    request: { type: 'rest', method: 'GET', path: '/api/ready' },
    expect: { status: [200], assertions: [{ path: '/status', equals: 'UP' }] },
    timeoutMs: 2000,
    latencyBudgetMs: 1000,
    schedule: { interval: '30s', offset: '0s' },
  });

  it('adds a monitor from the API; it is validated, versioned, audited and scheduled without a restart', async () => {
    await start();
    const created = await api.call('PUT', '/api/v1/config/monitor/workspace-ready.cluster-a', { body: workspaceMonitor(h.mock.port), note: 'onboard cluster A' });
    expect(created.status).toBe(201);
    expect(created.json.entity.version).toBe(1);
    expect(h.pulse.catalog.byId.get('workspace-ready.cluster-a')?.enabled).toBe(true);

    await h.tickAt(T('09:00:00'));
    const n = await h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM check_results WHERE check_id = 'workspace-ready.cluster-a'");
    expect(Number(n!.n)).toBe(1);

    const checks = await api.call('GET', '/api/v1/checks');
    expect(checks.json.items.map((c: { id: string }) => c.id)).toContain('workspace-ready.cluster-a');
    const hist = await api.call('GET', '/api/v1/config/history?kind=monitor&id=workspace-ready.cluster-a');
    expect(hist.json.items[0]).toMatchObject({ action: 'create', actor: 'local-demo', note: 'onboard cluster A' });
    const audit = await api.call('GET', '/api/v1/audit');
    expect(audit.json.items.map((a: { action: string }) => a.action)).toContain('config.monitor.create');
  });

  it('tests a reviewed REST POST against the local dry-run endpoint', async () => {
    await start('operator');
    const request = {type:'rest', method:'POST', path:'/openservice/preview', body:{dryRun:true}};
    const monitor = {...workspaceMonitor(h.mock.port), baseUrl:'http://127.0.0.1:' + h.mock.port, request};
    expect((await api.call('POST','/api/v1/monitors/test',{monitor})).status).toBe(422);
    const reviewed = {by:'demo', date:'2026-01-01', note:'Local preview only'};
    const result = await api.call('POST','/api/v1/monitors/test',{monitor:{...monitor,request:{...request,reviewed}}});
    expect(result.json).toMatchObject({ran:true,httpStatus:200,outcome:'ok'});
  });

  it('refuses an invalid change with the list of problems and saves nothing', async () => {
    await start();
    const bad = { ...workspaceMonitor(h.mock.port), request: { type: 'graphql', method: 'POST', query: 'mutation Drop { drop }' } };
    const r = await api.call('PUT', '/api/v1/config/monitor/bad-monitor', { body: bad });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.json.issues)).toContain('mutation operations are not allowed');
    expect(await h.pulse.store.get('monitor', 'bad-monitor')).toBeNull();
    // Deleting a contact point that monitors still use is refused too.
    const del = await api.call('DELETE', '/api/v1/config/contact/portal-oncall');
    expect(del.status).toBe(422);
    expect(del.json.issues.map((i: { message: string }) => i.message)).toContain('unknown contact point "portal-oncall"');
  });

  it('detects concurrent edits with versions', async () => {
    await start();
    const cur = (await api.call('GET', '/api/v1/config/monitor/reference-lookup')).json.entity;
    const edit = { ...cur.body, latencyBudgetMs: 1200 };
    expect((await api.call('PUT', '/api/v1/config/monitor/reference-lookup', { body: edit, ifVersion: cur.version })).status).toBe(200);
    const stale = await api.call('PUT', '/api/v1/config/monitor/reference-lookup', { body: { ...cur.body, latencyBudgetMs: 900 }, ifVersion: cur.version });
    expect(stale.status).toBe(409);
    expect(h.pulse.catalog.byId.get('reference-lookup')!.latencyBudgetMs).toBe(1200);
  });

  it('operators disable and re-enable monitoring; an open incident is closed with the reason and the notified groups are told', async () => {
    await start('operator');
    await h.tickAt(T('08:59:30'));
    h.mock.setMode('reference', 'http503');
    await h.tickAt(T('09:00:00'));
    await h.tickAt(T('09:00:30'));
    await h.pulse.worker.drain(h.clock.now());
    expect(h.mail.sent).toHaveLength(1);

    expect((await api.call('POST', '/api/v1/monitors/reference-lookup/enabled', { enabled: false, reason: '' })).status).toBe(400);
    const off = await api.call('POST', '/api/v1/monitors/reference-lookup/enabled', { enabled: false, reason: 'provider decommissioning test tenant' });
    expect(off.status).toBe(200);
    const inc = (await h.db.get<{ state: string; resolved_by: string; resolution: string }>('SELECT state, resolved_by, resolution FROM incidents'))!;
    expect(inc).toMatchObject({ state: 'closed', resolved_by: 'local-demo' });
    expect(inc.resolution).toContain('provider decommissioning test tenant');
    await h.pulse.worker.drain(h.clock.now());
    expect(h.mail.sent.map((m) => m.subject)).toEqual(['[PROD][CRITICAL][OPEN] Application Reference – lookup failed', '[PROD][CRITICAL][CLOSED] Application Reference – lookup incident closed']);
    const closed = h.mail.sent[1];
    expect(closed.to).toEqual(h.mail.sent[0].to);
    expect(closed.text).toContain('Monitoring of this API is paused');
    expect(closed.text).toMatch(/Notified groups: +portal-oncall, reference-team \(owner\)/);

    const before = Number((await h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM check_results'))!.n);
    await h.tickAt(T('09:01:00'));
    expect(Number((await h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM check_results'))!.n)).toBe(before);

    expect((await api.call('POST', '/api/v1/monitors/reference-lookup/enabled', { enabled: true })).status).toBe(200);
    await h.tickAt(T('09:01:30'));
    expect(Number((await h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM check_results'))!.n)).toBe(before + 1);
    const monitor = (await api.call('GET', '/api/v1/config/monitor/reference-lookup')).json.entity;
    expect((await api.call('PUT', '/api/v1/config/monitor/reference-lookup', { body: { ...monitor.body, description: 'Edited by on-call' }, ifVersion: monitor.version })).status).toBe(200);
    expect((await api.call('PUT', '/api/v1/config/auth/ref', { body: {} })).status).toBe(403);
    expect((await api.call('GET', '/api/v1/users')).status).toBe(403);
  });

  it('changes the schedule interval live', async () => {
    await start('operator');
    await h.tickAt(T('09:00:00'));
    expect((await api.call('POST', '/api/v1/monitors/reference-lookup/interval', { interval: '5s' })).status).toBe(422); // timeout 5000ms must be shorter
    expect((await api.call('POST', '/api/v1/monitors/reference-lookup/interval', { interval: '2m' })).status).toBe(200);
    expect(h.pulse.catalog.byId.get('reference-lookup')!.policy.intervalMs).toBe(120_000);
    for (let t = T('09:00:30'); t <= T('09:04:00'); t += 30_000) await h.tickAt(t);
    const rows = await h.db.all<{ scheduled_at: number }>("SELECT scheduled_at FROM check_results WHERE kind = 'scheduled' ORDER BY scheduled_at");
    expect(rows.map((r) => new Date(Number(r.scheduled_at)).toISOString().slice(11, 19))).toEqual(['09:00:00', '09:02:00', '09:04:00']);
    // The gap left by the longer interval is not reported as missed checks.
    expect(await h.db.all("SELECT * FROM schedule_gaps WHERE reason = 'scheduler_unavailable'")).toEqual([]);
    expect((await api.call('POST', '/api/v1/monitors/reference-lookup/interval', { interval: null })).status).toBe(200);
    expect(h.pulse.catalog.byId.get('reference-lookup')!.policy.intervalMs).toBe(30_000);
  });

  it('routing rules and policies edited from the API decide who is emailed and when', async () => {
    await start();
    const put = (kind: string, id: string, body: unknown) => api.call('PUT', `/api/v1/config/${kind}/${id}`, { body });
    expect((await put('contact', 'external-api-desk', { to: ['api-desk@example.invalid'], description: 'External API service desk' })).status).toBe(201);
    expect((await put('contact', 'cto-office', { to: ['cto-office@example.invalid'] })).status).toBe(201);
    expect((await put('route', 'critical-external', { name: 'Critical external APIs', match: { importance: ['critical'], scope: ['external'] }, notify: ['external-api-desk'], escalateTo: ['cto-office'] })).status).toBe(201);
    // Open faster: one failure is enough for critical monitors now.
    const pol = (await api.call('GET', '/api/v1/config/policy/critical')).json.entity;
    expect((await put('policy', 'critical', { ...pol.body, failuresToOpen: 1, escalateAfter: '5m' })).status).toBe(200);

    await h.tickAt(T('08:59:30'));
    h.mock.setMode('reference', 'http503');
    await h.tickAt(T('09:00:00'));
    await h.pulse.worker.drain(h.clock.now());
    expect(h.mail.sent).toHaveLength(1);
    expect(h.mail.sent[0].to).toEqual(['api-desk@example.invalid', 'portal-oncall@example.invalid', 'reference-team@example.invalid']);
    for (let t = T('09:00:30'); t <= T('09:05:00'); t += 30_000) await h.tickAt(t);
    await h.pulse.worker.drain(h.clock.now());
    const esc = h.mail.sent.find((m) => m.subject.includes('ESCALATED'))!;
    expect(esc.to).toEqual(expect.arrayContaining(['cto-office@example.invalid', 'duty-manager@example.invalid']));

    const check = (await api.call('GET', '/api/v1/checks/reference-lookup')).json.check;
    expect(check.routingRules).toEqual(['critical-external']);
    expect(check.notify).toEqual(expect.arrayContaining(['portal-oncall', 'external-api-desk', 'owner:reference-team']));
  });

  it('records who was emailed, who closed or fixed the incident and the root cause; reports include them', async () => {
    await start();
    await h.tickAt(T('08:59:30'));
    h.mock.setMode('reference', 'http503');
    await h.tickAt(T('09:00:00'));
    await h.tickAt(T('09:00:30'));
    await h.pulse.worker.drain(h.clock.now());
    const id = (await h.db.get<{ id: string }>('SELECT id FROM incidents'))!.id;
    expect((await api.call('POST', `/api/v1/incidents/${id}/ack`, { note: 'investigating' })).status).toBe(200);
    expect((await api.call('POST', `/api/v1/incidents/${id}/notes`, { text: 'Gateway returns 503 for all tenants; vendor ticket 4411' })).status).toBe(201);
    h.mock.setMode('reference', 'healthy');
    await h.tickAt(T('09:01:00'));
    await h.tickAt(T('09:01:30'));
    expect((await api.call('PUT', `/api/v1/incidents/${id}/review`, { rootCause: 'Expired gateway certificate', resolution: 'Certificate renewed by the vendor', fixedBy: 'reference-team (J. Doe)' })).status).toBe(200);

    const detail = (await api.call('GET', `/api/v1/incidents/${id}`)).json;
    expect(detail.incident).toMatchObject({ state: 'resolved', resolvedBy: 'pulse', acknowledgedBy: 'local-demo', rootCause: 'Expired gateway certificate', fixedBy: 'reference-team (J. Doe)', reviewBy: 'local-demo' });
    expect(detail.notifications[0].recipients).toEqual(['portal-oncall@example.invalid', 'reference-team@example.invalid']);
    expect(detail.events.map((e: { type: string }) => e.type)).toEqual(expect.arrayContaining(['opened', 'acknowledged', 'note', 'resolved', 'review_updated']));

    const report = (await api.call('GET', `/api/v1/reports?from=${encodeURIComponent('2026-12-20T08:00:00Z')}&to=${encodeURIComponent('2026-12-20T09:02:00Z')}`)).json;
    expect(report.totals.incidents).toBe(1);
    expect(report.totals.mttaMs).toBe(0);
    const m = report.monitors.find((x: { id: string }) => x.id === 'reference-lookup');
    // The report ends at the current time (09:01:30), so the 09:01:30 result is outside it.
    expect(m).toMatchObject({ incidents: 1, failed: 2, checks: 4, availability: 0.5, mttrMs: 90_000 });
    expect(m.downtimeMs).toBe(90_000);
    expect(report.incidents[0]).toMatchObject({ rootCause: 'Expired gateway certificate', fixedBy: 'reference-team (J. Doe)', resolvedBy: 'pulse' });
    const uptime = (await api.call('GET', '/api/v1/uptime?hours=1&buckets=120')).json;
    const recent = (await api.call('GET', '/api/v1/uptime?minutes=10&buckets=40')).json;
    expect(recent.bucketMs).toBe(15_000);
    const history = recent.buckets['reference-lookup'];
    expect(history.reduce((n: number, b: { completed: number }) => n + b.completed, 0)).toBe(4);
    expect(history.reduce((n: number, b: { valid: number }) => n + b.valid, 0)).toBe(2);
    expect(history).toContainEqual(expect.objectContaining({ s: 'ok', durationMs: expect.any(Number) }));
    expect(uptime.buckets['reference-lookup'].map((b: { s: string }) => b.s)).toEqual(expect.arrayContaining(['down', 'ok']));
  });

  it('operators can close an incident manually with a reason', async () => {
    await start('operator');
    await h.tickAt(T('08:59:30'));
    h.mock.setMode('reference', 'http503');
    await h.tickAt(T('09:00:00'));
    await h.tickAt(T('09:00:30'));
    const id = (await h.db.get<{ id: string }>('SELECT id FROM incidents'))!.id;
    expect((await api.call('POST', `/api/v1/incidents/${id}/close`, { reason: 'no' })).status).toBe(400);
    const r = await api.call('POST', `/api/v1/incidents/${id}/close`, { reason: 'False alarm: synthetic fixture removed by mistake' });
    expect(r.json).toMatchObject({ state: 'closed', resolvedBy: 'local-demo' });
    // Still failing: counting starts again and a new incident opens after the threshold.
    await h.tickAt(T('09:01:00'));
    expect(Number((await h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM incidents WHERE state = 'open'"))!.n)).toBe(0);
    await h.tickAt(T('09:01:30'));
    expect(Number((await h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM incidents WHERE state = 'open'"))!.n)).toBe(1);
  });

  it('tests an unsaved monitor without storing anything', async () => {
    await start('operator');
    const r = await api.call('POST', '/api/v1/monitors/test', { monitor: { ...workspaceMonitor(h.mock.port), id: 'draft' } });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ran: true, outcome: 'ok', httpStatus: 200 });
    const bad = await api.call('POST', '/api/v1/monitors/test', { monitor: { ...workspaceMonitor(h.mock.port), id: 'draft', baseUrl: 'https://example.com/x' } });
    expect(bad.json).toMatchObject({ ran: false, reasonCode: 'CONFIG' });
    expect(Number((await h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM check_results'))!.n)).toBe(0);
    expect(await h.pulse.store.get('monitor', 'draft')).toBeNull();
  });

  it('deletes a monitor but keeps its history; the id cannot be reused', async () => {
    await start();
    await api.call('PUT', '/api/v1/config/monitor/temp-monitor', { body: workspaceMonitor(h.mock.port) });
    await h.tickAt(T('09:00:00'));
    expect((await api.call('DELETE', '/api/v1/config/monitor/temp-monitor?note=no%20longer%20needed')).status).toBe(200);
    expect(h.pulse.catalog.byId.has('temp-monitor')).toBe(false);
    expect(Number((await h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM check_results WHERE check_id = 'temp-monitor'"))!.n)).toBe(1);
    expect((await api.call('PUT', '/api/v1/config/monitor/temp-monitor', { body: workspaceMonitor(h.mock.port) })).status).toBe(409);
    const deleted = (await api.call('GET', '/api/v1/config/monitor?deleted=true')).json.items.find((e: { id: string }) => e.id === 'temp-monitor');
    expect(deleted.deletedBy).toBe('local-demo');
  });

  it('exports and re-imports the configuration; a dry run changes nothing', async () => {
    await start();
    const res = await fetch(`${api.base}/api/v1/config/export`);
    const yaml = await res.text();
    const def = YAML.parse(yaml);
    expect(def.checks.map((c: { id: string }) => c.id)).toEqual(['reference-lookup']);
    def.checks[0].latencyBudgetMs = 1400;
    const dry = await api.call('POST', '/api/v1/config/import', { yaml: YAML.stringify(def), dryRun: true });
    expect(dry.json).toMatchObject({ dryRun: true, changes: [{ kind: 'monitor', id: 'reference-lookup', action: 'update' }] });
    expect(h.pulse.catalog.byId.get('reference-lookup')!.latencyBudgetMs).toBe(1500);
    expect((await api.call('POST', '/api/v1/config/import', { yaml: YAML.stringify(def) })).status).toBe(200);
    expect(h.pulse.catalog.byId.get('reference-lookup')!.latencyBudgetMs).toBe(1400);
  });

  it('the database is the source of truth after the first start: a restart does not re-apply the seed', async () => {
    await start();
    await api.call('POST', '/api/v1/monitors/reference-lookup/interval', { interval: '1m' });
    await api.close();
    await h.restart();
    api = await serve(h.pulse.app);
    expect(h.pulse.catalog.byId.get('reference-lookup')!.policy.intervalMs).toBe(60_000);
  });

  it('viewers can read configuration but not addresses, and cannot change anything', async () => {
    await start('viewer');
    const contacts = (await api.call('GET', '/api/v1/config/contact')).json.items;
    expect(JSON.stringify(contacts)).not.toContain('@example.invalid');
    expect((await api.call('POST', '/api/v1/monitors/reference-lookup/enabled', { enabled: false, reason: 'trying to disable' })).status).toBe(403);
    expect((await api.call('GET', '/api/v1/config/export')).status).toBe(403);
  });
});
