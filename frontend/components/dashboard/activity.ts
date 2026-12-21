import type { CheckView, Uptime } from '../../types';

export const categories = ['internal', 'external', 'failed'] as const;

export interface Activity {
  internal: number;
  external: number;
  failed: number;
  duration: number;
}

const empty = (): Activity => ({ internal: 0, external: 0, failed: 0, duration: 0 });
export const valid = (a: Activity) => a.internal + a.external;
export const volume = (a: Activity) => valid(a) + a.failed;
export const average = (a: Activity) => valid(a) ? a.duration / valid(a) : null;

// Count each completed probe exactly once. Slow responses are valid.
// Timeouts and failures have no valid latency and must not drag down the average.
export function activity(checks: Pick<CheckView, 'scope' | 'id'>[], history: Uptime) {
  const count = Math.round((Date.parse(history.to) - Date.parse(history.from)) / history.bucketMs);
  const total = empty();
  const points = Array.from({ length: count }, empty);
  for (const check of checks) {
    history.buckets[check.id]?.forEach((bucket, i) => {
      for (const row of [total, points[i]]) {
        row[check.scope] += bucket.valid;
        row.failed += bucket.completed - bucket.valid;
        row.duration += bucket.durationMs;
      }
    });
  }
  // Expand the recent samples on first start, leaving internal gaps intact.
  const first = points.findIndex(p => volume(p) > 0);
  const offset = Math.max(0, Math.min(first, count - 8));
  const step = Math.ceil((count - offset) / 10);
  const bars: (Activity & { start: number; end: number })[] = [];
  for (let i = offset; i < count; i += step) {
    const bar = empty();
    const end = Math.min(i + step, count);
    for (const point of points.slice(i, end)) {
      for (const key of categories) bar[key] += point[key];
      bar.duration += point.duration;
    }
    bars.push({ ...bar, start: i, end });
  }
  return { bars, total };
}
