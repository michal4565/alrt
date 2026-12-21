import { afterEach, describe, expect, it } from 'vitest';
import { runProbe } from '../backend/probe/probe.js';
import { FakeTransport, harness, referenceCatalogDef, sampleCatalogDef, T, type Harness } from './helpers.js';

const stateOf = (h: Harness, id = 'reference-lookup') => h.db.get<Record<string, number | string | null>>('SELECT * FROM check_state WHERE check_id = ?', [id]);

async function prime(h: Harness, at = T('08:59:30')) {
  await h.tickAt(at); // schedules
  await h.tickAt(at); // runs healthy baseline
}

describe('incident policy', () => {
  let h: Harness;
  afterEach(async () => {
    await h?.close();
    h = undefined as unknown as Harness;
  });

  it('isolated failure warns but never opens an incident', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('08:59:00') });
    await prime(h);
    h.mock.setMode('reference', 'http500');
    await h.tickAt(T('09:00:00'));
    expect((await stateOf(h))!.consecutive_failures).toBe(1);
    h.mock.setMode('reference', 'healthy');
    await h.tickAt(T('09:00:30'));
    expect((await stateOf(h))!.consecutive_failures).toBe(0);
    expect(await h.db.all('SELECT id FROM incidents')).toHaveLength(0);
    expect(await h.jobs()).toHaveLength(0);
  });

  it('three consecutive slow valid responses open a Degraded incident, then failures upgrade it to Down', async () => {
    h = await harness({ catalog: () => referenceCatalogDef([], {}), start: T('08:59:00') });
    h.pulse.catalog.byId.get('reference-lookup')!.latencyBudgetMs = 50;
    await prime(h);
    h.mock.setMode('reference', 'slow'); // 120ms > 50ms budget
    for (const t of ['09:00:00', '09:00:30']) await h.tickAt(T(t));
    expect(await h.db.all('SELECT id FROM incidents')).toHaveLength(0);
    await h.tickAt(T('09:01:00'));
    let inc = (await h.db.get<{ kind: string; state: string; id: string }>('SELECT * FROM incidents'))!;
    expect(inc.kind).toBe('degraded');
    expect((await h.jobs())[0].subject).toContain('degraded (slow responses)');
    h.mock.setMode('reference', 'http503');
    await h.tickAt(T('09:01:30'));
    await h.tickAt(T('09:02:00'));
    inc = (await h.db.get<{ kind: string; state: string; id: string }>('SELECT * FROM incidents'))!;
    expect(inc.kind).toBe('down');
    expect(await h.db.all('SELECT id FROM incidents')).toHaveLength(1);
    expect((await h.jobs()).map((j) => j.event)).toEqual(['open', 'upgrade']);
  });

  it('a slow result resets recovery progress; two within-budget successes are required', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('08:59:00') });
    h.pulse.catalog.byId.get('reference-lookup')!.latencyBudgetMs = 50;
    await prime(h);
    h.mock.setMode('reference', 'http503');
    await h.tickAt(T('09:00:00'));
    await h.tickAt(T('09:00:30'));
    h.mock.setMode('reference', 'healthy');
    await h.tickAt(T('09:01:00'));
    h.mock.setMode('reference', 'slow');
    await h.tickAt(T('09:01:30'));
    h.mock.setMode('reference', 'healthy');
    await h.tickAt(T('09:02:00'));
    expect((await h.db.get<{ state: string }>('SELECT state FROM incidents'))!.state).toBe('open');
    await h.tickAt(T('09:02:30'));
    expect((await h.db.get<{ state: string }>('SELECT state FROM incidents'))!.state).toBe('resolved');
  });

  it('missing data never resolves: a scheduler gap resets recovery and raises a monitoring fault', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('08:59:00') });
    await prime(h);
    h.mock.setMode('reference', 'http503');
    await h.tickAt(T('09:00:00'));
    await h.tickAt(T('09:00:30'));
    h.mock.setMode('reference', 'healthy');
    await h.tickAt(T('09:01:00')); // one success
    // Pulse was down 09:01:30 - 09:04:30
    await h.tickAt(T('09:05:00'));
    const gap = (await h.db.get<{ missed: number; reason: string; from_at: number }>('SELECT * FROM schedule_gaps'))!;
    expect(gap).toMatchObject({ missed: 7, reason: 'scheduler_unavailable', from_at: T('09:01:30') });
    expect(await h.db.all("SELECT kind FROM monitoring_faults WHERE resolved_at IS NULL")).toEqual([{ kind: 'schedule_gap' }]);
    expect((await h.db.get<{ state: string }>('SELECT state FROM incidents'))!.state).toBe('open');
    await h.tickAt(T('09:05:30'));
    expect((await h.db.get<{ state: string }>('SELECT state FROM incidents'))!.state).toBe('resolved');
    expect(await h.db.all('SELECT kind FROM monitoring_faults WHERE resolved_at IS NULL')).toHaveLength(0);
  });

  it('maintenance holds notifications, keeps evidence, and releases the opening alert when it expires', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('08:59:00') });
    await prime(h);
    await h.db.run("INSERT INTO suppressions (id, kind, selector, starts_at, ends_at, actor, reason, created_at) VALUES ('m1','maintenance',?,?,?,'op1','planned upgrade',?)", [
      JSON.stringify({ checkIds: ['reference-lookup'] }),
      T('09:00:00'),
      T('09:02:00'),
      T('08:59:40'),
    ]);
    h.mock.setMode('reference', 'http503');
    await h.tickAt(T('09:00:00'));
    await h.tickAt(T('09:00:30'));
    await h.tickAt(T('09:01:30'));
    expect(await h.db.all('SELECT id FROM incidents')).toHaveLength(1);
    expect(await h.jobs()).toHaveLength(0);
    expect((await h.db.all<{ in_maintenance: number }>("SELECT in_maintenance FROM check_results WHERE kind='scheduled' AND scheduled_at >= ?", [T('09:00:00')])).every((r) => r.in_maintenance === 1)).toBe(true);
    await h.tickAt(T('09:02:00')); // expired, still failing
    expect((await h.jobs()).map((j) => j.event)).toEqual(['open']);
    const events = await h.db.all<{ type: string }>('SELECT type FROM incident_events ORDER BY at, type');
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['opened', 'notification_held', 'notification_released', 'notify_open']));
  });

  it('acknowledgement stops reminders and escalation while monitoring continues', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('08:59:00') });
    await prime(h);
    h.mock.setMode('reference', 'http503');
    await h.tickAt(T('09:00:00'));
    await h.tickAt(T('09:00:30'));
    const inc = (await h.db.get<{ id: string }>('SELECT id FROM incidents'))!;
    await h.pulse.incidents.acknowledge(inc.id, { id: 'op1', role: 'operator' }, 'investigating', T('09:01:00'));
    for (let t = T('09:01:00'); t <= T('09:40:00'); t += 30_000) await h.tickAt(t);
    expect((await h.jobs()).map((j) => j.event)).toEqual(['open']);
    expect(Number((await h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM check_results WHERE scheduled_at > ?", [T('09:01:00')]))!.n)).toBeGreaterThan(70);
  });

  it('two clusters with different outcomes produce independent states', async () => {
    h = await harness({ catalog: () => sampleCatalogDef(), start: T('09:00:00') });
    h.mock.setMode('workspace-cluster-b', 'wrongFixture');
    for (let t = T('09:00:00'); t <= T('09:02:00'); t += 5000) await h.tickAt(t);
    const a = (await stateOf(h, 'workspace-readiness.cluster-a'))!;
    const b = (await stateOf(h, 'workspace-readiness.cluster-b'))!;
    expect(a.last_outcome).toBe('ok');
    expect(b.last_outcome).toBe('fail');
    expect(b.last_reason).toBe('ASSERTION');
    const incs = await h.db.all<{ check_id: string; cluster: string }>('SELECT check_id, cluster FROM incidents');
    expect(incs).toEqual([{ check_id: 'workspace-readiness.cluster-b', cluster: 'cluster-b' }]);
  });

  it('disabled endpoints are never scheduled or contacted', async () => {
    h = await harness({ catalog: () => sampleCatalogDef(), start: T('09:00:00') });
    for (let t = T('09:00:00'); t <= T('09:01:00'); t += 5000) await h.tickAt(t);
    const ids = (await h.db.all<{ check_id: string }>('SELECT check_id FROM check_state')).map((r) => r.check_id);
    expect(ids).not.toContain('approval-message-publisher');
    expect(ids).not.toContain('pipeline-launcher');
    expect(ids).toContain('reference-lookup');
    const r = await runProbe(h.pulse.catalog.byId.get('pipeline-launcher')!, h.pulse.probe, 'x');
    expect(r.reasonCode).toBe('CONFIG');
  });

  it('a missing secret is a monitoring error, not a dependency outage', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('08:59:00'), env: { REFERENCE_CLIENT_ID: '' } });
    await prime(h);
    await h.tickAt(T('09:00:00'));
    await h.tickAt(T('09:00:30'));
    const st = (await stateOf(h))!;
    expect(st.last_outcome).toBe('error');
    expect(st.last_reason).toBe('MISSING_SECRET');
    expect(await h.db.all('SELECT id FROM incidents')).toHaveLength(0);
    expect(await h.db.all("SELECT kind, check_id FROM monitoring_faults WHERE resolved_at IS NULL")).toEqual([{ kind: 'probe_error', check_id: 'reference-lookup' }]);
    expect(h.mock.hits('reference')).toBe(0);
  });

  it('429 defers the next run per Retry-After and records the skipped slots', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('08:59:00') });
    await prime(h);
    h.mock.setMode('reference', 'throttled');
    await h.tickAt(T('09:00:00'));
    expect((await stateOf(h))!.last_reason).toBe('THROTTLED');
    const hits = h.mock.hits('reference');
    await h.tickAt(T('09:00:30'));
    await h.tickAt(T('09:01:00'));
    expect(h.mock.hits('reference')).toBe(hits);
    expect((await h.db.get<{ reason: string }>('SELECT reason FROM schedule_gaps'))!.reason).toBe('rate_limited');
    h.mock.setMode('reference', 'healthy');
    await h.tickAt(T('09:02:00'));
    await h.tickAt(T('09:02:00'));
    expect(h.mock.hits('reference')).toBe(hits + 1);
  });
});

describe('notification delivery', () => {
  let h: Harness;
  afterEach(async () => {
    await h?.close();
    h = undefined as unknown as Harness;
  });

  async function openReferenceIncident(h: Harness) {
    await prime(h);
    h.mock.setMode('reference', 'http503');
    await h.tickAt(T('09:00:00'));
    await h.tickAt(T('09:00:30'));
  }

  it('reports a failed dispatcher through the independent transport', async () => {
    const dispatcher = new FakeTransport('dispatcher', ['notification-dispatcher.v2']);
    const v2 = sampleCatalogDef().checks as Record<string, unknown>[];
    const dispatcherCheck = { ...v2.find((c) => c.id === 'notification-dispatcher.v2'), schedule: { offset: '0s', interval: '30s' }, policy: { failuresToOpen: 2 } };
    h = await harness({ catalog: () => referenceCatalogDef([dispatcherCheck]), start: T('08:59:00'), transports: (smtp) => [dispatcher, smtp] });
    await prime(h);
    h.mock.setMode('mail-v2', 'http503');
    await h.tickAt(T('09:00:00'));
    await h.tickAt(T('09:00:30'));
    const inc = (await h.db.get<{ check_id: string }>('SELECT check_id FROM incidents'))!;
    expect(inc.check_id).toBe('notification-dispatcher.v2');
    await h.pulse.worker.drain(h.clock.now());
    expect(dispatcher.sent).toHaveLength(0);
    expect(h.mail.sent).toHaveLength(1);
    expect(h.mail.sent[0].subject).toContain('Notification Dispatcher');
    const attempt = (await h.db.get<{ transport: string; detail: string }>('SELECT transport, detail FROM delivery_attempts'))!;
    expect(attempt.transport).toBe('fake-smtp');
    expect(attempt.detail).toContain('skipped: dispatcher');
  });

  it('persists alerts and raises a delivery fault when no independent route exists', async () => {
    const dispatcher = new FakeTransport('dispatcher', ['reference-lookup']);
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('08:59:00'), transports: () => [dispatcher] });
    await openReferenceIncident(h);
    await h.pulse.worker.drain(h.clock.now());
    expect((await h.jobs())[0].state).toBe('blocked');
    expect(await h.db.all("SELECT kind FROM monitoring_faults WHERE resolved_at IS NULL")).toEqual([{ kind: 'delivery_blocked' }]);
    expect(dispatcher.sent).toHaveLength(0);
  });

  it('retries with bounded backoff, records each attempt and marks the job exhausted', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('08:59:00') });
    await openReferenceIncident(h);
    h.mail.fail = true;
    for (let i = 0; i < 12; i++) {
      await h.pulse.worker.drain(h.clock.now());
      h.clock.advance(20 * 60_000);
    }
    const job = (await h.jobs())[0];
    expect(job.state).toBe('exhausted');
    expect(Number((await h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM delivery_attempts'))!.n)).toBe(6);
    expect(await h.db.all("SELECT kind FROM monitoring_faults WHERE resolved_at IS NULL")).toContainEqual({ kind: 'delivery_exhausted' });
    h.mail.fail = false;
    expect(await h.pulse.worker.retry((await h.db.get<{ id: string }>('SELECT id FROM notification_jobs'))!.id, h.clock.now())).toBe(true);
    await h.pulse.worker.drain(h.clock.now());
    expect((await h.jobs())[0].state).toBe('accepted');
  });

  it('cancels a queued outage notice when the incident recovers first (no stale alerts)', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('08:59:00') });
    await openReferenceIncident(h);
    h.mail.fail = true;
    await h.pulse.worker.drain(h.clock.now()); // attempt 1 fails, job waits for backoff
    h.mock.setMode('reference', 'healthy');
    await h.tickAt(T('09:01:00'));
    await h.tickAt(T('09:01:30'));
    h.mail.fail = false;
    h.clock.advance(3_600_000);
    await h.pulse.worker.drain(h.clock.now());
    const jobs = await h.jobs();
    expect(jobs.map((j) => [j.event, j.state])).toEqual([
      ['open', 'cancelled'],
      ['resolved', 'accepted'],
    ]);
    expect(h.mail.sent.map((m) => m.subject)).toEqual(['[PROD][CRITICAL][RESOLVED] Application Reference – lookup recovered']);
  });

  it('sends nothing on recovery when no outage notice was ever attempted', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('08:59:00') });
    await openReferenceIncident(h);
    h.mock.setMode('reference', 'healthy');
    await h.tickAt(T('09:01:00'));
    await h.tickAt(T('09:01:30'));
    await h.pulse.worker.drain(h.clock.now());
    expect((await h.jobs()).map((j) => [j.event, j.state])).toEqual([['open', 'cancelled']]);
    expect(h.mail.sent).toHaveLength(0);
  });

  it('low importance incidents go to the daily digest only', async () => {
    h = await harness({ catalog: () => sampleCatalogDef(), start: T('07:58:00'), settings: { PULSE_DIGEST_HOUR_UTC: '8' } });
    h.mock.setMode('resource-storageclasses', 'empty');
    for (let t = T('07:58:00'); t <= T('08:03:00'); t += 10_000) await h.tickAt(t);
    const inc = (await h.db.get<{ importance: string }>("SELECT importance FROM incidents WHERE check_id = 'resource-storageclasses'"))!;
    expect(inc.importance).toBe('low');
    const jobs = (await h.jobs()).filter((j) => j.subject.includes('LOW'));
    // One digest per target: the routed contact point and the owner team.
    expect(jobs.map((j) => j.event)).toEqual(['digest', 'digest']);
    expect(jobs.map((j) => JSON.parse(j.target_groups)[0]).sort()).toEqual(['owner:platform-team', 'platform-digest']);
    expect(jobs[0].subject).toContain('[LOCAL][LOW][DIGEST]');
  });
});
