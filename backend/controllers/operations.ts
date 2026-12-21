import { resolveSecret } from '../config/secrets.js';
import type { Db } from '../db/db.js';
import { wrap, type ApiContext } from '../http/shared.js';

/** For external observers: 200 only if the database answers and a scheduler heartbeat is recent. No data exposed. */
async function schedulerHealth(db: Db, now: number): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  try {
    const hb = await db.get<{ v: string }>("SELECT v FROM kv WHERE k = 'scheduler_heartbeat'");
    const age = hb ? Math.round((now - Number(hb.v)) / 1000) : null;
    const ok = age != null && age < 60;
    return { ok, body: { status: ok ? 'ok' : 'scheduler heartbeat stale', heartbeatAgeSeconds: age } };
  } catch {
    return { ok: false, body: { status: 'database unavailable' } };
  }
}

/** Refreshes gauges that are derived from the database. */
export async function refreshGauges(ctx: Pick<ApiContext, 'db' | 'metrics'>): Promise<void> {
  const { db, metrics } = ctx;
  metrics.openIncidents.reset();
  for (const r of await db.all<{ importance: string; n: number }>("SELECT importance, COUNT(*) AS n FROM incidents WHERE state = 'open' GROUP BY importance")) metrics.openIncidents.set({ importance: r.importance }, Number(r.n));
  metrics.mailPending.set(Number((await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notification_jobs WHERE state IN ('pending','failed','blocked','sending')"))?.n ?? 0));
  metrics.mailBlocked.set(Number((await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notification_jobs WHERE state = 'blocked'"))?.n ?? 0));
  metrics.faults.set(Number((await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM monitoring_faults WHERE resolved_at IS NULL'))?.n ?? 0));
}

export type Operations = Pick<ApiContext, 'db' | 'metrics' | 'catalog' | 'settings' | 'env' | 'clock'>;

export function createOperationsController(ctx: Operations) {
  const { db, clock } = ctx;
  const heartbeat = wrap(async function heartbeat(_req, res) {
    const h = await schedulerHealth(db, clock.now());
    res.status(h.ok ? 200 : 503).setHeader('cache-control', 'no-store').json(h.body);
  });
  const ready = wrap(async function ready(_req, res) {
    const ok = await db.ping();
    ctx.metrics.dbUp.set(ok ? 1 : 0);
    res.status(ok ? 200 : 503).json({ status: ok ? 'ready' : 'database unavailable', revision: ctx.catalog().revisionId });
  });

  const metrics = wrap(async function metrics(_req, res) {
    await refreshGauges(ctx);
    res.type(ctx.metrics.registry.contentType).send(await ctx.metrics.registry.metrics());
  });

  const opsMetrics = wrap(async function opsMetrics(req, res) {
    const token = resolveSecret(ctx.settings.metricsTokenEnv, ctx.env, ctx.settings.secretsDir);
    const given = /^Bearer\s+(.+)$/i.exec(req.header('authorization') ?? '')?.[1];
    if (!token || given !== token) {
      res.status(401).json({ error: 'metrics token required' });
      return;
    }
    await refreshGauges(ctx);
    res.type(ctx.metrics.registry.contentType).send(await ctx.metrics.registry.metrics());
  });

  return { heartbeat, ready, metrics, opsMetrics };
}
