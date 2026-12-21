import { afterEach, describe, expect, it } from 'vitest';
import { harness, referenceCatalogDef, T, type Harness } from './helpers.js';

/**
 * The acceptance timeline from the specification, end to end:
 * config -> probe (real HTTP to the loopback mock) -> PostgreSQL -> incident engine -> email job -> worker -> restart.
 */
describe('acceptance: critical GraphQL lookup outage', () => {
  let h: Harness;
  afterEach(async () => {
    await h?.close();
    h = undefined as unknown as Harness;
  });

  it('opens one incident, survives restart, combines reminder+escalation, resolves once', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('08:59:00') });

    // Healthy baseline so "last success" is known.
    await h.tickAt(T('08:59:30')); // first tick only schedules (first slot >= now)
    await h.tickAt(T('08:59:30'));
    expect((await h.db.get<{ last_outcome: string }>("SELECT last_outcome FROM check_state WHERE check_id = 'reference-lookup'"))!.last_outcome).toBe('ok');

    // 09:00:00 the lookup fails (HTTP 503): warning only.
    h.mock.setMode('reference', 'http503');
    await h.tickAt(T('09:00:00'));
    let st = (await h.db.get<{ consecutive_failures: number; open_incident_id: string | null }>("SELECT * FROM check_state WHERE check_id = 'reference-lookup'"))!;
    expect(st.consecutive_failures).toBe(1);
    expect(st.open_incident_id).toBeNull();
    expect(await h.jobs()).toHaveLength(0);

    // 09:00:30 HTTP 200 with GraphQL errors: confirmed -> one incident, one opening email queued.
    h.mock.setMode('reference', 'graphqlErrors');
    await h.tickAt(T('09:00:30'));
    const incidents = await h.db.all<{ id: string; state: string; first_failure_at: number; opened_at: number; reason_code: string }>('SELECT * FROM incidents');
    expect(incidents).toHaveLength(1);
    const inc = incidents[0];
    expect(inc.state).toBe('open');
    expect(inc.first_failure_at).toBe(T('09:00:00'));
    expect(inc.opened_at).toBe(T('09:00:30'));
    expect(inc.reason_code).toBe('GRAPHQL_ERRORS');
    let jobs = await h.jobs();
    expect(jobs.map((j) => j.event)).toEqual(['open']);
    expect(jobs[0].subject).toBe('[PROD][CRITICAL][OPEN] Application Reference – lookup failed');
    await h.pulse.worker.drain(h.clock.now());
    expect(h.mail.sent).toHaveLength(1);
    expect(h.mail.sent[0].to).toEqual(['portal-oncall@example.invalid', 'reference-team@example.invalid']);
    expect(h.mail.sent[0].text).toContain(inc.id);
    expect(h.mail.sent[0].text).toContain('Potentially affected');

    // Further failures every 30s do not create more email.
    for (let t = T('09:01:00'); t <= T('09:07:30'); t += 30_000) await h.tickAt(t);

    // Restart Pulse on the same database: same incident, counters preserved.
    await h.restart();
    for (let t = T('09:08:00'); t <= T('09:15:00'); t += 30_000) await h.tickAt(t);
    expect(await h.db.all("SELECT id FROM incidents WHERE state = 'open'")).toEqual([{ id: inc.id }]);
    jobs = await h.jobs();
    expect(jobs.map((j) => j.event)).toEqual(['open']);

    // 09:15:30 still unacknowledged: exactly one combined reminder + escalation.
    await h.tickAt(T('09:15:30'));
    jobs = await h.jobs();
    expect(jobs.map((j) => j.event)).toEqual(['open', 'escalation']);
    const esc = jobs[1];
    expect(esc.subject).toBe('[PROD][CRITICAL][ESCALATED][REMINDER] Application Reference – lookup failed');
    expect(JSON.parse(esc.target_groups)).toEqual(expect.arrayContaining(['portal-oncall', 'portal-escalation']));
    await h.pulse.worker.drain(h.clock.now());
    expect(h.mail.sent).toHaveLength(2);
    expect(h.mail.sent[1].to).toContain('duty-manager@example.invalid');

    // Healthy at 09:16:00 and 09:16:30 -> resolves once, one recovery message.
    h.mock.setMode('reference', 'healthy');
    await h.tickAt(T('09:16:00'));
    expect((await h.db.get<{ state: string }>('SELECT state FROM incidents WHERE id = ?', [inc.id]))!.state).toBe('open');
    await h.tickAt(T('09:16:30'));
    const resolved = (await h.db.get<{ state: string; resolved_at: number }>('SELECT * FROM incidents WHERE id = ?', [inc.id]))!;
    expect(resolved.state).toBe('resolved');
    expect(resolved.resolved_at).toBe(T('09:16:30'));
    await h.tickAt(T('09:17:00'));
    await h.tickAt(T('09:17:30'));
    jobs = await h.jobs();
    expect(jobs.map((j) => j.event)).toEqual(['open', 'escalation', 'resolved']);
    expect(jobs[2].subject).toBe('[PROD][CRITICAL][RESOLVED] Application Reference – lookup recovered');
    expect(jobs[2].body).toContain('Outage duration:      16m 30s');
    await h.pulse.worker.drain(h.clock.now());
    expect(h.mail.sent).toHaveLength(3);
    expect(h.mail.sent[2].to).toEqual(expect.arrayContaining(['portal-oncall@example.invalid', 'duty-manager@example.invalid']));
    expect(await h.db.all('SELECT id FROM incidents')).toHaveLength(1);
  });
});
