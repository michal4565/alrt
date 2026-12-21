import type { UsageService } from '../usage/usage.js';
import { HttpError, gateEvidence, toApi, wrap, type ApiContext } from '../http/shared.js';

const num = (v: unknown, d: number, lo: number, hi: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.trunc(n))) : d;
};

/**
 * Data for the live dashboard. Everything is computed from stored results on request, so every
 * instance answers the same and nothing here keeps state besides the usage cache.
 */

export function createLiveController(ctx: ApiContext, usage: UsageService, checkViews: (now: number) => Promise<Record<string, unknown>[]>) {
  const { db, clock } = ctx;

  const scoped = (scope: unknown) => ctx.catalog().checks.filter(c => !scope || scope === 'all' || c.scope === scope);

  const results = wrap(async function results(req, res) {
    const from = Number(req.query.from);
    const to = Number(req.query.to);
    const filter = String(req.query.filter ?? 'all');
    const offset = num(req.query.offset, 0, 0, 100_000_000);
    const conditions = new Map([
      ['all', 'TRUE'],
      ['ok', "outcome = 'ok'"],
      ['slow', "outcome = 'slow'"],
      ['failed', "outcome IN ('fail','error')"],
      ['response', "outcome IN ('ok','slow')"],
      ['passed', "in_maintenance = 0 AND outcome IN ('ok','slow')"],
      ['unavailable', "in_maintenance = 0 AND outcome = 'fail'"],
      ['completed', "in_maintenance = 0 AND outcome IN ('ok','slow','fail')"],
    ]);
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from || to - from > 26 * 3600000 ||
        !conditions.has(filter) || !['all','internal','external'].includes(String(req.query.scope ?? 'all'))) {
      throw new HttpError(400, 'Choose a valid scope, result filter and time range up to 26 hours.');
    }
    const checks = scoped(req.query.scope).filter(c => !req.query.check || c.id === req.query.check);
    const names = new Map(checks.map(c => [c.id, c]));
    const rows = await db.all<{check_id:string; scheduled_at:number; outcome:string; reason_code:string; duration_ms:number|null; http_status:number|null}>(
      `SELECT check_id, scheduled_at, outcome, reason_code, duration_ms, http_status
       FROM check_results WHERE kind = 'scheduled' AND scheduled_at >= ? AND scheduled_at < ?
       AND check_id IN (SELECT jsonb_array_elements_text(?::jsonb)) AND ${conditions.get(filter)}
       ORDER BY scheduled_at DESC, check_id LIMIT 51 OFFSET ?`,
      [from, to, JSON.stringify(checks.map(c => c.id)), offset],
    );
    res.setHeader('cache-control', 'no-store');
    res.json({ more: rows.length > 50, items: rows.slice(0,50).map(r => {
      const check = names.get(r.check_id)!;
      return { id:r.check_id, service:check.service, operation:check.operation, scope:check.scope,
        at:new Date(Number(r.scheduled_at)).toISOString(), outcome:r.outcome, reason:r.reason_code,
        ms:r.duration_ms, status:r.http_status };
    }) });
  });

  const dashboard = wrap(async function dashboard(req, res) {
    const now = clock.now();
    const minutes = num(req.query.minutes, 60, 5, 24 * 60);
    const buckets = num(req.query.buckets, 60, 10, 240);
    const size = Math.ceil((minutes * 60_000) / buckets);
    const from = now - size * buckets;
    const checks = scoped(req.query.scope);
    const ids = JSON.stringify(checks.map(c => c.id));
    const overall = await db.all<{ b: number; ok: number; slow: number; fail: number; err: number; p50: number | null; p95: number | null }>(
      `SELECT ((scheduled_at - ?) / ?)::int AS b,
         COUNT(*) FILTER (WHERE outcome = 'ok') AS ok, COUNT(*) FILTER (WHERE outcome = 'slow') AS slow,
         COUNT(*) FILTER (WHERE outcome = 'fail') AS fail, COUNT(*) FILTER (WHERE outcome = 'error') AS err,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE outcome IN ('ok','slow')) AS p50,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE outcome IN ('ok','slow')) AS p95
       FROM check_results WHERE kind = 'scheduled' AND scheduled_at >= ? AND scheduled_at < ? AND check_id IN (SELECT jsonb_array_elements_text(?::jsonb)) GROUP BY b`,
      [from, size, from, now, ids],
    );
    const per = await db.all<{ check_id: string; b: number; n: number; bad: number; slow: number; avg: number | null }>(
      `SELECT check_id, ((scheduled_at - ?) / ?)::int AS b, COUNT(*) AS n,
         COUNT(*) FILTER (WHERE outcome IN ('fail','error')) AS bad, COUNT(*) FILTER (WHERE outcome = 'slow') AS slow,
         AVG(duration_ms) FILTER (WHERE outcome IN ('ok','slow')) AS avg
       FROM check_results WHERE kind = 'scheduled' AND scheduled_at >= ? AND scheduled_at < ? AND check_id IN (SELECT jsonb_array_elements_text(?::jsonb)) GROUP BY check_id, b`,
      [from, size, from, now, ids],
    );
    const stats = await db.all<{ check_id: string; n: number; bad: number; p95: number | null; last_ms: number | null }>(
      `SELECT check_id, COUNT(*) AS n, COUNT(*) FILTER (WHERE outcome IN ('fail','error')) AS bad,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE outcome IN ('ok','slow')) AS p95,
         (ARRAY_AGG(duration_ms ORDER BY scheduled_at DESC))[1] AS last_ms
       FROM check_results WHERE kind = 'scheduled' AND scheduled_at >= ? AND scheduled_at < ? AND check_id IN (SELECT jsonb_array_elements_text(?::jsonb)) GROUP BY check_id`,
      [from, now, ids],
    );
    const day = 24 * 3_600_000;
    const hourly = await db.all<{ b: number; good: number; done: number; bad_checks: number }>(
      `SELECT ((scheduled_at - ?) / ?)::int AS b,
         COUNT(*) FILTER (WHERE outcome IN ('ok','slow') AND in_maintenance = 0) AS good,
         COUNT(*) FILTER (WHERE outcome IN ('ok','slow','fail') AND in_maintenance = 0) AS done,
         COUNT(DISTINCT check_id) FILTER (WHERE outcome = 'fail' AND in_maintenance = 0) AS bad_checks
       FROM check_results WHERE kind = 'scheduled' AND scheduled_at >= ? AND scheduled_at < ? AND check_id IN (SELECT jsonb_array_elements_text(?::jsonb)) GROUP BY b`,
      [now - day, day / 48, now - day, now, ids],
    );

    const series = Array.from({ length: buckets }, (_, i) => ({ t: new Date(from + i * size).toISOString(), ok: 0, slow: 0, fail: 0, error: 0, p50: null as number | null, p95: null as number | null }));
    for (const r of overall) {
      const s = series[Number(r.b)];
      if (!s) continue;
      Object.assign(s, { ok: Number(r.ok), slow: Number(r.slow), fail: Number(r.fail), error: Number(r.err), p50: r.p50 == null ? null : Math.round(Number(r.p50)), p95: r.p95 == null ? null : Math.round(Number(r.p95)) });
    }
    const monitors: Record<string, { latency: (number | null)[]; bad: (number | null)[]; checks: number; failRatio: number | null; p95Ms: number | null; lastMs: number | null }> = {};
    for (const c of checks) monitors[c.id] = { latency: Array.from({ length: buckets }, () => null), bad: Array.from({ length: buckets }, () => null), checks: 0, failRatio: null, p95Ms: null, lastMs: null };
    for (const r of per) {
      const m = monitors[r.check_id];
      const i = Number(r.b);
      if (!m || i < 0 || i >= buckets) continue;
      m.latency[i] = r.avg == null ? null : Math.round(Number(r.avg));
      m.bad[i] = Number(r.n) ? Number(r.bad) / Number(r.n) : null;
    }
    for (const r of stats) {
      const m = monitors[r.check_id];
      if (!m) continue;
      m.checks = Number(r.n);
      m.failRatio = Number(r.n) ? Number(r.bad) / Number(r.n) : null;
      m.p95Ms = r.p95 == null ? null : Math.round(Number(r.p95));
      m.lastMs = r.last_ms == null ? null : Number(r.last_ms);
    }
    const availability = Array.from({ length: 48 }, (_, i) => ({ t: new Date(now - day + (i * day) / 48).toISOString(), a: null as number | null, failing: 0 }));
    for (const r of hourly) {
      const a = availability[Number(r.b)];
      if (!a) continue;
      a.a = Number(r.done) ? Number(r.good) / Number(r.done) : null;
      a.failing = Number(r.bad_checks);
    }
    res.setHeader('cache-control', 'no-store');
    res.json({ scope: req.query.scope ?? 'all', serverTime: new Date(now).toISOString(), from: new Date(from).toISOString(), bucketMs: size, series, monitors, availability });
  });

  const usageStats = wrap(async function usageStats(req, res) {
    res.json(await usage.get(num(req.query.minutes, 60, 5, 24 * 60), num(req.query.buckets, 30, 6, 240)));
  });

  /** What is wrong right now, worst first, with the evidence of the latest failure. */
  const problems = wrap(async function problems(req, res) {
    const now = clock.now();
    const views = (await checkViews(now)) as (Record<string, unknown> & { id: string; status: string; stale: boolean; enabled: boolean; importance: string; openIncidentId: string | null })[];
    const rank: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, unassigned: 4 };
    const srank: Record<string, number> = { down: 0, config_error: 1, pending: 2, degraded: 3, unknown: 4 };
    const bad = views.filter((v) => v.enabled && (['down', 'degraded', 'pending', 'config_error'].includes(v.status) || v.stale));
    const items = [];
    for (const v of bad) {
      const last = await db.get<Record<string, unknown>>(
        "SELECT scheduled_at, duration_ms, outcome, http_status, reason_code, reason_class, detail, observed, correlation_id, diagnostics FROM check_results WHERE check_id = ? AND kind = 'scheduled' AND outcome <> 'ok' ORDER BY scheduled_at DESC LIMIT 1",
        [v.id],
      );
      const lastOk = await db.get<{ t: number | null }>("SELECT MAX(scheduled_at) AS t FROM check_results WHERE check_id = ? AND kind = 'scheduled' AND outcome = 'ok'", [v.id]);
      const since = await db.get<{ t: number | null }>("SELECT MIN(scheduled_at) AS t FROM check_results WHERE check_id = ? AND kind = 'scheduled' AND outcome <> 'ok' AND scheduled_at > ?", [v.id, Number(lastOk?.t ?? 0)]);
      const recent = await db.all<{ outcome: string }>("SELECT outcome FROM check_results WHERE check_id = ? AND kind = 'scheduled' ORDER BY scheduled_at DESC LIMIT 30", [v.id]);
      const inc = v.openIncidentId ? await db.get('SELECT * FROM incidents WHERE id = ?', [v.openIncidentId]) : undefined;
      if (last) gateEvidence(req, [last]);
      items.push({
        check: v,
        incident: inc ? toApi(inc) : null,
        lastFailure: last ? toApi(last) : null,
        since: since?.t ? new Date(Number(since.t)).toISOString() : null,
        recent: recent.map((r) => r.outcome).reverse(),
      });
    }
    items.sort((a, b) => (rank[a.check.importance] ?? 9) - (rank[b.check.importance] ?? 9) || (srank[a.check.status] ?? 9) - (srank[b.check.status] ?? 9) || String(a.since).localeCompare(String(b.since)));
    res.setHeader('cache-control', 'no-store');
    res.json({ serverTime: new Date(now).toISOString(), items });
  });

  return { results, dashboard, usageStats, problems };
}
