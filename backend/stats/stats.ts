import type { ResolvedCheck } from '../config/catalog.js';
import type { Db } from '../db/db.js';
import { hourStart } from '../util/time.js';

export function p95(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
}

export interface WindowStats {
  from: number;
  to: number;
  expected: number;
  completed: number;
  valid: number;
  slow: number;
  failed: number;
  errors: number;
  maintenance: number;
  /** valid / completed (outside maintenance); null = N/A (empty denominator). */
  availability: number | null;
  /** within-budget / valid. */
  latencyCompliance: number | null;
  /** completed / expected. */
  coverage: number | null;
  p95Ms: number | null;
  avgMs: number | null;
  gaps: { from_at: number; to_at: number; missed: number; reason: string }[];
  source: 'raw' | 'hourly';
}

const ratio = (a: number, b: number) => (b > 0 ? a / b : null);

/**
 * Availability = valid scheduled responses / completed scheduled checks outside planned maintenance.
 * Slow-but-valid counts as available; latency compliance is tracked separately. Monitoring errors
 * (Pulse could not verify) are not completed checks: they lower coverage, not availability.
 */
export async function windowStats(db: Db, check: ResolvedCheck, from: number, to: number, firstSeenAt: number | null, rawRetentionMs: number): Promise<WindowStats> {
  const I = check.policy.intervalMs;
  const effectiveFrom = Math.max(from, firstSeenAt ?? to);
  const gaps = await db.all<{ from_at: number; to_at: number; missed: number; reason: string }>(
    'SELECT from_at, to_at, missed, reason FROM schedule_gaps WHERE check_id = ? AND to_at >= ? AND from_at <= ? ORDER BY from_at',
    [check.id, from, to],
  );
  const useHourly = to - from > rawRetentionMs;
  let s: Omit<WindowStats, 'availability' | 'latencyCompliance' | 'coverage' | 'gaps' | 'from' | 'to' | 'expected'>;
  let expected: number;
  if (!useHourly) {
    const rows = await db.all<{ outcome: string; duration_ms: number; in_maintenance: number }>(
      "SELECT outcome, duration_ms, in_maintenance FROM check_results WHERE check_id = ? AND kind = 'scheduled' AND scheduled_at >= ? AND scheduled_at < ?",
      [check.id, from, to],
    );
    const counted = rows.filter((r) => !r.in_maintenance && r.outcome !== 'error');
    const validRows = counted.filter((r) => r.outcome === 'ok' || r.outcome === 'slow');
    const durations = validRows.map((r) => Number(r.duration_ms));
    s = {
      completed: counted.length,
      valid: validRows.length,
      slow: counted.filter((r) => r.outcome === 'slow').length,
      failed: counted.filter((r) => r.outcome === 'fail').length,
      errors: rows.filter((r) => r.outcome === 'error').length,
      maintenance: rows.filter((r) => r.in_maintenance).length,
      p95Ms: p95(durations),
      avgMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
      source: 'raw',
    };
    expected = Math.max(0, Math.floor((to - effectiveFrom) / I)) - s.maintenance;
  } else {
    const rows = await db.all<Record<string, number>>('SELECT * FROM hourly_aggregates WHERE check_id = ? AND hour_start >= ? AND hour_start < ?', [check.id, hourStart(from), to]);
    const sum = (k: string) => rows.reduce((a, r) => a + Number(r[k] ?? 0), 0);
    const weighted = rows.filter((r) => r.valid > 0);
    s = {
      completed: sum('completed'),
      valid: sum('valid'),
      slow: sum('slow'),
      failed: sum('failed'),
      errors: sum('errors'),
      maintenance: sum('maintenance'),
      p95Ms: weighted.length ? Math.max(...weighted.map((r) => Number(r.p95_ms))) : null, // conservative upper bound across hours
      avgMs: weighted.length ? Math.round(weighted.reduce((a, r) => a + r.avg_ms * r.valid, 0) / Math.max(1, sum('valid'))) : null,
      source: 'hourly',
    };
    expected = sum('expected') - s.maintenance;
  }
  return {
    from,
    to,
    expected: Math.max(expected, 0),
    ...s,
    availability: ratio(s.valid, s.completed),
    latencyCompliance: ratio(s.valid - s.slow, s.valid),
    coverage: expected > 0 ? Math.min(1, s.completed / expected) : null,
    gaps,
  };
}

/** Rolls completed hours into hourly_aggregates (idempotent upsert). */
export async function aggregateHours(db: Db, checks: ResolvedCheck[], fromHour: number, toHourExclusive: number): Promise<number> {
  let n = 0;
  for (let h = fromHour; h < toHourExclusive; h += 3_600_000) {
    const any = await db.get("SELECT 1 AS x FROM check_results WHERE kind = 'scheduled' AND scheduled_at >= ? AND scheduled_at < ? LIMIT 1", [h, h + 3_600_000]);
    if (!any) continue;
    const rows = await db.all<{ check_id: string; outcome: string; duration_ms: number; in_maintenance: number }>(
      "SELECT check_id, outcome, duration_ms, in_maintenance FROM check_results WHERE kind = 'scheduled' AND scheduled_at >= ? AND scheduled_at < ?",
      [h, h + 3_600_000],
    );
    const by = new Map<string, typeof rows>();
    for (const r of rows) by.set(r.check_id, [...(by.get(r.check_id) ?? []), r]);
    for (const [checkId, list] of by) {
      const check = checks.find((c) => c.id === checkId);
      const counted = list.filter((r) => !r.in_maintenance && r.outcome !== 'error');
      const valid = counted.filter((r) => r.outcome === 'ok' || r.outcome === 'slow');
      const d = valid.map((r) => Number(r.duration_ms));
      await db.run(
        `INSERT INTO hourly_aggregates (check_id, hour_start, expected, completed, valid, slow, failed, errors, maintenance, p95_ms, avg_ms)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT (check_id, hour_start) DO UPDATE SET expected = excluded.expected, completed = excluded.completed, valid = excluded.valid,
           slow = excluded.slow, failed = excluded.failed, errors = excluded.errors, maintenance = excluded.maintenance, p95_ms = excluded.p95_ms, avg_ms = excluded.avg_ms`,
        [
          checkId,
          h,
          check ? Math.round(3_600_000 / check.policy.intervalMs) : list.length,
          counted.length,
          valid.length,
          counted.filter((r) => r.outcome === 'slow').length,
          counted.filter((r) => r.outcome === 'fail').length,
          list.filter((r) => r.outcome === 'error').length,
          list.filter((r) => r.in_maintenance).length,
          p95(d),
          d.length ? Math.round(d.reduce((a, b) => a + b, 0) / d.length) : null,
        ],
      );
      n++;
    }
  }
  return n;
}
