import { useCheckResults } from './dashboard/CheckResults';
import { Empty } from './Layout';
import { useState } from 'react';
import { X } from 'lucide-react';
import { localStamp } from '../format';
import type { UptimeBucket } from '../types';

const BUCKET_LABEL: Record<string, string> = { ok: 'Up', slow: 'Slow', partial: 'Partial outage', down: 'Down', maintenance: 'Maintenance', error: 'Not verified', none: 'No data' };

export function UptimeBar({ check, buckets, bucketMs, to, compact }: { check:string; buckets: UptimeBucket[] | undefined; bucketMs: number; to: string; compact?: boolean }) {
  const results = useCheckResults();
  if (!buckets) return <div className={`uptime ${compact ? 'compact' : ''}`} aria-hidden />;
  const end = Date.parse(to);
  const n = buckets.length;
  return (
    <>{results.drawer}<div className={`uptime ${compact ? 'compact' : ''}`} role="group" aria-label={`Uptime: ${buckets.filter((b) => b.s === 'down' || b.s === 'partial').length} of ${n} periods with failures`}>
      {buckets.map((b, i) => {
        const start = end - (n - i) * bucketMs;
        return <span key={i} className={b.s} style={{cursor:'pointer'}} onClick={e => {
          e.stopPropagation();
          results.open({check,from:start,to:start+bucketMs,filter:b.s === 'down' || b.s === 'partial' ? 'unavailable' : 'all'});
        }} data-tip={`${localStamp(start)} · ${BUCKET_LABEL[b.s] ?? b.s}${b.a != null ? ` (${(b.a * 100).toFixed(1)}% of checks passed)` : ''}\nSelect to list these checks.`} aria-label={`${localStamp(start)} ${BUCKET_LABEL[b.s] ?? b.s}`} />;
      })}
    </div></>
  );
}

export function UptimeLegend() {
  return (
    <div className="legend">
      <span>
        <i style={{ background: 'var(--ok)' }} />
        <span data-tip="Every check in this period passed within the response-time budget.">Up</span>
      </span>
      <span>
        <i style={{ background: 'var(--warn)' }} />
        <span data-tip="Checks passed, but at least one answered slower than the response-time budget.">Slow</span>
      </span>
      <span>
        <i style={{ background: 'linear-gradient(var(--down) 0 45%, var(--ok) 45%)' }} />
        <span data-tip="Some checks in this period failed and others passed.">Partial</span>
      </span>
      <span>
        <i style={{ background: 'var(--down)' }} />
        <span data-tip="Every check in this period failed.">Down</span>
      </span>
      <span>
        <i style={{ background: 'var(--maint)' }} />
        <span data-tip={'A planned maintenance window was active. Alerts were held.'}>Maintenance</span>
      </span>
      <span>
        <i style={{ background: 'var(--surface-3)' }} />
        <span data-tip="No check ran in this period: the monitor was new, paused or the scheduler was down.">No data</span>
      </span>
    </div>
  );
}

/** Latency over time with the latency budget line; failures marked in red. */
export function LatencyChart({ check, points, budgetMs, height = 200 }: { check:string; points: { t: string; ms: number; outcome: string }[]; budgetMs: number; height?: number }) {
  const results = useCheckResults();
  const [hover, setHover] = useState<number | null>(null);
  const W = 800;
  const H = height;
  const pad = { l: 44, r: 12, t: 12, b: 24 };
  if (points.length < 2) return <Empty title="Not enough data yet" />;
  const xs = points.map((p) => Date.parse(p.t));
  const x0 = xs[0];
  const x1 = xs[xs.length - 1] || x0 + 1;
  const maxY = Math.max(budgetMs * 1.25, ...points.map((p) => p.ms)) || 1;
  const X = (t: number) => pad.l + ((t - x0) / Math.max(1, x1 - x0)) * (W - pad.l - pad.r);
  const Y = (v: number) => H - pad.b - (v / maxY) * (H - pad.t - pad.b);
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${X(xs[i]).toFixed(1)},${Y(p.ms).toFixed(1)}`).join(' ');
  const area = `${line} L${X(x1).toFixed(1)},${H - pad.b} L${X(x0).toFixed(1)},${H - pad.b} Z`;
  const ticks = [0, 0.5, 1].map((f) => Math.round(maxY * f));
  const h = hover != null ? points[hover] : null;
  return (
    <div style={{ position: 'relative' }}>
      {results.drawer}
      <svg
        className="chart drill"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`Response time chart, ${points.length} results`}
        onClick={e => {
          const r = e.currentTarget.getBoundingClientRect();
          const t = x0 + (((e.clientX-r.left)/r.width)*W-pad.l)/(W-pad.l-pad.r)*(x1-x0);
          const from = xs.reduce((a,b)=>Math.abs(a-t)<Math.abs(b-t)?a:b);
          results.open({check,from,to:from+1,filter:'all'});
        }}
        onMouseLeave={() => setHover(null)}
        onPointerMove={(e) => {
          const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
          const t = x0 + (((e.clientX - r.left) / r.width) * W - pad.l) / (W - pad.l - pad.r) * (x1 - x0);
          let best = 0;
          for (let i = 1; i < xs.length; i++) if (Math.abs(xs[i] - t) < Math.abs(xs[best] - t)) best = i;
          setHover(best);
        }}
      >
        <defs>
          <linearGradient id="lat-fill" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
          </linearGradient>
        </defs>
        {ticks.map((v) => (
          <g key={v}>
            <line className="grid-line" x1={pad.l} x2={W - pad.r} y1={Y(v)} y2={Y(v)} />
            <text x={pad.l - 6} y={Y(v) + 4} textAnchor="end">
              {v} ms
            </text>
          </g>
        ))}
        <line className="budget" x1={pad.l} x2={W - pad.r} y1={Y(budgetMs)} y2={Y(budgetMs)} />
        <text x={W - pad.r} y={Y(budgetMs) - 5} textAnchor="end">
          budget {budgetMs} ms
        </text>
        <path d={area} fill="url(#lat-fill)" />
        <path d={line} fill="none" stroke="var(--accent)" strokeWidth={1.8} strokeLinejoin="round" />
        {points.map((p, i) => (p.outcome === 'fail' || p.outcome === 'error' ? <circle key={i} cx={X(xs[i])} cy={Y(p.ms)} r={3.2} fill="var(--down)" /> : null))}
        <text x={pad.l} y={H - 6}>
          {localStamp(x0).slice(11, 16)}
        </text>
        <text x={W - pad.r} y={H - 6} textAnchor="end">
          {localStamp(x1).slice(11, 16)} local
        </text>
        {h && hover != null && (
          <g>
            <line x1={X(xs[hover])} x2={X(xs[hover])} y1={pad.t} y2={H - pad.b} stroke="var(--border-strong)" />
            <circle cx={X(xs[hover])} cy={Y(h.ms)} r={4.5} fill="var(--surface)" stroke="var(--accent)" strokeWidth={2} />
          </g>
        )}
      </svg>
      {h && hover != null && (
        <div className="chart-tip" style={{ left: `${(X(xs[hover]) / W) * 100}%`, top: `${(Y(h.ms) / H) * 100}%` }}>
          {localStamp(h.t).slice(11, 19)} · {h.ms} ms · {h.outcome} · Select for details
        </div>
      )}
    </div>
  );
}

/** Daily availability bars (0-100%) with incident counts. */
export function DailyChart({ days, from, to }: { from:string; to:string; days: { day: string; availability: number | null; incidents: number }[] }) {
  const W = 800;
  const results = useCheckResults();
  const H = 180;
  const pad = { l: 40, r: 10, t: 10, b: 24 };
  if (!days.length) return <Empty title="No results in this period" />;
  const min = Math.min(0.95, ...days.map((d) => d.availability ?? 1));
  const floor = Math.max(0, Math.floor(min * 100 - 1) / 100);
  const bw = (W - pad.l - pad.r) / days.length;
  const Y = (v: number) => H - pad.b - ((v - floor) / (1 - floor)) * (H - pad.t - pad.b);
  return (
    <>{results.drawer}<svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Daily availability">
      {[floor, (floor + 1) / 2, 1].map((v) => (
        <g key={v}>
          <line className="grid-line" x1={pad.l} x2={W - pad.r} y1={Y(v)} y2={Y(v)} />
          <text x={pad.l - 6} y={Y(v) + 4} textAnchor="end">
            {(v * 100).toFixed(v === 1 ? 0 : 1)}%
          </text>
        </g>
      ))}
      {days.map((d, i) => {
        const a = d.availability ?? 0;
        const w = Math.min(bw * 0.64, 36);
        const x = pad.l + i * bw + (bw - w) / 2;
        const color = d.availability == null ? 'var(--surface-3)' : a >= 0.999 ? 'var(--ok)' : a >= 0.99 ? 'var(--warn)' : 'var(--down)';
        return (
          <g key={d.day} className="drill" onClick={() => {
            const day = new Date(d.day + "T00:00:00");
            results.open({from:Math.max(day.getTime(),Date.parse(from)),to:Math.min(day.setDate(day.getDate()+1),Date.parse(to)),filter:a < 1 && d.availability != null ? 'unavailable' : 'completed'});
          }}>
            <rect fill="transparent" x={x} y={pad.t} width={w} height={H-pad.t-pad.b}/>
            <rect x={x} y={Y(Math.max(a, floor))} width={w} height={H - pad.b - Y(Math.max(a, floor))} rx={3} fill={color}>
              <title>{`${d.day}: ${d.availability == null ? 'no data' : `${(a * 100).toFixed(3)}%`}, ${d.incidents} incident(s)`}</title>
            </rect>
            {(days.length <= 14 || i % Math.ceil(days.length / 10) === 0) && (
              <text x={x + w / 2} y={H - 6} textAnchor="middle">
                {d.day.slice(5)}
              </text>
            )}
          </g>
        );
      })}
    </svg></>
  );
}
