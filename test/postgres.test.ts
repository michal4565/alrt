import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgSingle, type Db } from '../backend/db/db.js';
import { migrate } from '../backend/db/migrations.js';
import { loadSettings } from '../backend/config/settings.js';
import { MockServer, mockEnv } from '../backend/mock/mockServer.js';
import { createPulse } from '../backend/pulse.js';
import { FakeClock } from '../backend/util/clock.js';
import { createLogger } from '../backend/util/log.js';
import { FakeTransport, referenceCatalogDef, T } from './helpers.js';
import { Retention } from '../backend/stats/retention.js';

/** Runs the same migrations and incident flow on a real PostgreSQL engine (PGlite, in-process WASM). */
describe('PostgreSQL dialect', () => {
  let pg: PGlite;
  let db: Db;
  let mock: MockServer;
  beforeAll(async () => {
    pg = new PGlite();
    db = pgSingle(pg as never);
    mock = new MockServer();
    await mock.start(0);
  });
  afterAll(async () => {
    await mock.stop();
    await db.close();
  });

  it('migrates idempotently', async () => {
    expect(await migrate(db, 1)).toEqual(['001_initial', '002_managed_config', '003_diagnostics', '004_access_and_settings', '005_user_activity']);
    expect(await migrate(db, 2)).toEqual([]);
  });

  it('opens, notifies and resolves an incident with leases and upserts', async () => {
    const env = { ...mockEnv(mock.port), NOTIFY_PORTAL_ONCALL: 'oncall@example.invalid', NOTIFY_PORTAL_ESCALATION: 'dm@example.invalid' };
    const clock = new FakeClock(T('08:59:30'));
    const mail = new FakeTransport();
    const pulse = await createPulse({
      settings: loadSettings({ PULSE_MODE: 'local', PULSE_PUBLIC_URL: 'https://p.example.invalid' }),
      env,
      db,
      clock,
      seed: () => referenceCatalogDef(),
      transports: [mail],
      log: createLogger({ sink: () => undefined }),
      mock,
      instanceId: 'pg-a',
    });
    const at = async (t: string) => {
      clock.set(T(t));
      await pulse.scheduler.tick();
    };
    await at('08:59:30');
    await at('08:59:30');
    mock.setMode('reference', 'graphqlErrors');
    await at('09:00:00');
    await at('09:00:30');
    await pulse.worker.drain(clock.now());
    expect(mail.sent).toHaveLength(1);
    for (let t = T('09:01:00'); t <= T('09:15:30'); t += 30_000) {
      clock.set(t);
      await pulse.scheduler.tick();
    }
    mock.setMode('reference', 'healthy');
    await at('09:16:00');
    await at('09:16:30');
    const jobs = await db.all<{ event: string }>('SELECT event FROM notification_jobs ORDER BY created_at');
    expect(jobs.map((j) => j.event)).toEqual(['open', 'escalation', 'resolved']);
    const inc = (await db.get<{ state: string; failed_checks: number }>('SELECT state, failed_checks FROM incidents'))!;
    expect(inc.state).toBe('resolved');
    expect(typeof inc.failed_checks).toBe('number');
    const r = new Retention({ db, log: createLogger({ sink: () => undefined }), policy: { resultsDays: 30, historyDays: 365 }, checks: () => pulse.catalog.checks });
    const out = await r.run(T('11:00:00'));
    expect(out.aggregated).toBeGreaterThan(0);
    await pulse.stop();
  });
});
