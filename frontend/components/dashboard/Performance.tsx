import { HELP, Hint } from '../Tips';
import { clockTime,viewerZone } from '../../format';
import { useCheckResults } from './CheckResults';
import { useState } from 'react';
import type { CheckView, Uptime, UptimeBucket } from '../../types';

export function metrics(items: UptimeBucket[]) {
  let completed = 0, valid = 0, duration = 0;
  for (const item of items) {
    completed += item.completed;
    valid += item.valid;
    duration += item.durationMs;
  }
  return { available: completed ? valid / completed : null, ms: valid ? duration / valid : null };
}

export const latency = (ms: number | null) => ms == null ? '—' : ms.toFixed(ms < 10 ? 1 : 0) + ' ms';

type Point = number | null;

// Start a new line after a gap. A single sample is drawn as a dot.
function Trace({ points, max, id }: { points: Point[]; max: number; id: string }) {
  const x = (i: number) => (i + 0.5) * 600 / points.length;
  const y = (v: number) => 150 - v / max * 150;
  const paths: string[] = [], fills: string[] = [];
  let path = '', start = 0;
  points.forEach((v, i) => {
    if (v == null) return;
    if (!path) start = x(i);
    path += (path ? ' L' : 'M') + x(i) + ',' + y(v);
    if (points[i+1] == null) {
      paths.push(path);
      fills.push(path + ' V150 H' + start + ' Z');
      path = '';
    }
  });
  return <g style={{color: 'var(--' + id + ')'}}>
    <defs><linearGradient id={id} x2="0" y2="1">
      <stop stopColor="currentColor" stopOpacity=".33" />
      <stop offset="1" stopColor="currentColor" stopOpacity=".015" />
    </linearGradient></defs>
    <path d={fills.join(' ')} fill={'url(#' + id + ')'} />
    <path d={paths.join(' ')} fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    {points.map((v,i) => v != null && (i === points.length-1 || (points[i-1] == null && points[i+1] == null)) &&
      <circle key={i} cx={x(i)} cy={y(v)} r="3" fill="currentColor" />)}
  </g>;
}

export function Performance({ checks, history }: { checks: CheckView[]; history: Uptime | null }) {
  const results = useCheckResults();
  const [hover, setHover] = useState<number | null>(null);
  if (!history) return <div className="card skeleton" />;
  const start = Date.parse(history.from);
  const total = Math.round((Date.parse(history.to) - start) / history.bucketMs);
  // Trim empty leading intervals on startup, preserving gaps between checks.
  const first = Math.min(total, ...checks.map(c => {
    const i = history.buckets[c.id]?.findIndex(b => b.s !== 'none') ?? -1;
    return i < 0 ? total : i;
  }));
  const offset = first === total ? 0 : Math.min(first, total - 4);
  const count = total - offset;
  const from = start + offset * history.bucketMs;
  const time = (i: number, seconds = false) => clockTime(from + i * history.bucketMs,seconds);
  const series = (['internal','external'] as const).map(scope => {
    const rows = checks.filter(c => c.scope === scope).map(c => history.buckets[c.id] ?? []);
    const points = Array.from({length: count}, (_, i) => metrics(rows.map(r => r[i + offset]).filter(Boolean)).ms);
    return {scope, label: scope === 'internal' ? 'Internal' : 'External', points, avg: metrics(rows.flat()).ms};
  });
  const values = series.flatMap(s => s.points).filter((n): n is number => n != null);
  const peak = Math.max(1, ...values);
  const scale = 10 ** Math.floor(Math.log10(peak / 4));
  const max = 4 * scale * Math.ceil(peak / 4 / scale);
  return <section className="card performance">
    <div className="row"><h2>Response time<Hint text={HELP.avgResponse + ' Hover the chart to read a time slice; select it to list the passed checks.'} /></h2><span className="spacer"/><span className="muted xs" data-tip={HELP.localTime}>Average · {viewerZone}</span></div>
    <div className="series">{series.map(s => <span key={s.scope} className={s.scope}>
      <i/>{s.label} <b>{latency(s.avg)}</b>
    </span>)}</div>
    {results.drawer}
    <div className="plot drill" onClick={e => {
      const box = e.currentTarget.getBoundingClientRect();
      const i = Math.max(0, Math.min(count-1, Math.floor((e.clientX-box.left) / box.width * count)));
      results.open({from: from + i * history.bucketMs, to:from + (i+1) * history.bucketMs, filter:'passed'});
    }} onPointerLeave={() => setHover(null)}
      onPointerMove={e => {
        const box = e.currentTarget.getBoundingClientRect();
        setHover(Math.max(0, Math.min(count-1, Math.floor((e.clientX-box.left) / box.width * count))));
      }}>
      {[0,1,2,3,4].map(i => <div className="gridline" key={i} style={{bottom: i*25+'%'}}><span>{+(max*i/4).toFixed(2)}</span></div>)}
      <svg viewBox="0 0 600 150" preserveAspectRatio="none" role="img" aria-label="Average valid response time in milliseconds by scope">
        {series.map(s => <Trace key={s.scope} points={s.points} max={max} id={s.scope}/>)}
      </svg>
      {!values.length && <span className="plot-empty">No valid responses in this window</span>}
      {hover != null && <div className="cursor" style={{left: (hover+.5)*100/count+'%'}}>
        <div style={hover >= count/2 ? {right:8} : {left:8}}>
          {time(hover,true)} – {time(hover+1,true)}
          {series.map(s => <span key={s.scope} className={s.scope}><i/>{s.label} {latency(s.points[hover])}</span>)}
        </div>
      </div>}
    </div>
    <div className="x-axis">{[0,1,2,3,4].map(i => <span key={i}>{time(count*i/4, count * history.bucketMs < 300_000)}</span>)}</div>
  </section>;
}
