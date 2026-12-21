import type { RuntimeCatalog } from '../config/catalog.js';
import type { Settings } from '../config/settings.js';
import { resolveSecret } from '../config/secrets.js';
import type { Db } from '../db/db.js';
import { httpRequest } from '../probe/http.js';
import { sanitizeText } from '../util/sanitize.js';

/**
 * Traffic per API. With PULSE_USAGE_PROMETHEUS_URL set, Pulse asks Prometheus (or Thanos / the
 * OpenShift monitoring stack) for the real request and error rate of each API, identified by the
 * monitor's usageKey matched against PULSE_USAGE_LABEL. Without it, the panel shows Pulse's own
 * checks and says so. Results are cached for 30 seconds and never stored.
 */

export interface UsageSeries {
  /** Requests per minute, one value per bucket (null where the source had no sample). */
  rate: (number | null)[];
  /** Errors per minute, one value per bucket. */
  errors: (number | null)[];
  total: number | null;
  errorRatio: number | null;
  current: number | null;
}

export interface UsageResult {
  source: 'prometheus' | 'pulse';
  sourceName: string;
  from: string;
  to: string;
  bucketMs: number;
  error: string | null;
  items: Record<string, UsageSeries & { mapped: boolean; key: string | null }>;
}

type Matrix = { metric: Record<string, string>; values: [number, string][] }[];

export class UsageService {
  private cache = new Map<string, { at: number; value: UsageResult }>();
  constructor(
    private d: { db: Db; settings: Settings; env: NodeJS.ProcessEnv; catalog: () => RuntimeCatalog; now: () => number; ca?: string[] },
  ) {}

  get configured(): boolean {
    return !!this.d.settings.usage.prometheusUrl;
  }

  async get(minutes: number, buckets: number): Promise<UsageResult> {
    const key = `${minutes}:${buckets}`;
    const now = this.d.now();
    const hit = this.cache.get(key);
    if (hit && now - hit.at < 30_000) return hit.value;
    const value = this.configured ? await this.fromPrometheus(minutes, buckets, now) : await this.fromPulse(minutes, buckets, now);
    this.cache.set(key, { at: now, value });
    return value;
  }

  private async query(q: string, start: number, end: number, stepSec: number): Promise<Matrix> {
    const base = this.d.settings.usage.prometheusUrl!;
    const u = new URL(`${base}/api/v1/query_range`);
    u.searchParams.set('query', q);
    u.searchParams.set('start', String(Math.floor(start / 1000)));
    u.searchParams.set('end', String(Math.floor(end / 1000)));
    u.searchParams.set('step', String(stepSec));
    const token = resolveSecret(this.d.settings.usage.tokenEnv, this.d.env, this.d.settings.secretsDir);
    const res = await httpRequest({ url: u, method: 'GET', headers: { accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, timeoutMs: 8000, maxBytes: 8 * 1024 * 1024, ca: this.d.ca });
    if (res.status !== 200) throw new Error(`Prometheus answered HTTP ${res.status}`);
    const body = JSON.parse(res.body.toString('utf8')) as { status?: string; data?: { resultType?: string; result?: Matrix } };
    if (body.status !== 'success' || body.data?.resultType !== 'matrix') throw new Error('Prometheus returned no time series');
    return body.data.result ?? [];
  }

  private async fromPrometheus(minutes: number, buckets: number, now: number): Promise<UsageResult> {
    const u = this.d.settings.usage;
    const stepMs = Math.max(15_000, Math.round((minutes * 60_000) / buckets / 1000) * 1000);
    const end = Math.floor(now / stepMs) * stepMs;
    const start = end - stepMs * (buckets - 1);
    const out: UsageResult = { source: 'prometheus', sourceName: u.sourceName, from: new Date(start).toISOString(), to: new Date(end).toISOString(), bucketMs: stepMs, error: null, items: {} };
    let req: Matrix = [];
    let err: Matrix = [];
    try {
      [req, err] = await Promise.all([this.query(u.requestsQuery, start, end, stepMs / 1000), this.query(u.errorsQuery, start, end, stepMs / 1000)]);
    } catch (e) {
      out.error = sanitizeText((e as Error).message || (e as { code?: string }).code || 'query failed', 200);
    }
    const toSeries = (m: Matrix, key: string) => {
      const arr: (number | null)[] = Array.from({ length: buckets }, () => null);
      for (const s of m) {
        if (s.metric[u.label] !== key) continue;
        for (const [t, v] of s.values) {
          const i = Math.round((t * 1000 - start) / stepMs);
          const n = Number(v);
          if (i >= 0 && i < buckets && Number.isFinite(n)) arr[i] = (arr[i] ?? 0) + n * 60;
        }
      }
      return arr;
    };
    for (const c of this.d.catalog().checks) {
      const key = c.usageKey ?? null;
      if (!key || out.error) {
        out.items[c.id] = { mapped: !!key, key, rate: [], errors: [], total: null, errorRatio: null, current: null };
        continue;
      }
      const rate = toSeries(req, key);
      const errors = toSeries(err, key);
      out.items[c.id] = { mapped: true, key, rate, errors, ...summarize(rate, errors, stepMs) };
    }
    return out;
  }

  /** Pulse's own checks: how often each API was called by Pulse and how many of those calls failed. */
  private async fromPulse(minutes: number, buckets: number, now: number): Promise<UsageResult> {
    const size = Math.ceil((minutes * 60_000) / buckets);
    const from = now - size * buckets;
    const rows = await this.d.db.all<{ check_id: string; b: number; n: number; f: number }>(
      `SELECT check_id, ((scheduled_at - ?) / ?)::int AS b, COUNT(*) AS n, COUNT(*) FILTER (WHERE outcome IN ('fail','error')) AS f
       FROM check_results WHERE scheduled_at >= ? AND scheduled_at < ? GROUP BY check_id, b`,
      [from, size, from, now],
    );
    const out: UsageResult = { source: 'pulse', sourceName: 'Pulse checks', from: new Date(from).toISOString(), to: new Date(now).toISOString(), bucketMs: size, error: null, items: {} };
    const perMin = 60_000 / size;
    for (const c of this.d.catalog().checks) out.items[c.id] = { mapped: true, key: null, rate: Array.from({ length: buckets }, () => 0), errors: Array.from({ length: buckets }, () => 0), total: 0, errorRatio: null, current: null };
    for (const r of rows) {
      const it = out.items[r.check_id];
      const i = Number(r.b);
      if (!it || i < 0 || i >= buckets) continue;
      it.rate[i] = Number(r.n) * perMin;
      it.errors[i] = Number(r.f) * perMin;
    }
    for (const it of Object.values(out.items)) Object.assign(it, summarize(it.rate, it.errors, size));
    return out;
  }
}

function summarize(rate: (number | null)[], errors: (number | null)[], stepMs: number): Pick<UsageSeries, 'total' | 'errorRatio' | 'current'> {
  const sum = (a: (number | null)[]) => a.reduce<number>((s, v) => s + (v ?? 0), 0);
  const r = sum(rate);
  const e = sum(errors);
  const lastIdx = [...rate.keys()].reverse().find((i) => rate[i] != null);
  return {
    total: Math.round((r * stepMs) / 60_000),
    errorRatio: r > 0 ? Math.min(1, e / r) : null,
    current: lastIdx === undefined ? null : rate[lastIdx],
  };
}
