import { HELP, Hint } from '../Tips';
import { clockTime,viewerZone,localStamp } from '../../format';
import { useCheckResults } from './CheckResults';
import { useState } from 'react';
import { Activity as Pulse, ArrowUpRight } from 'lucide-react';
import type { CheckView, Uptime } from '../../types';
import { pct } from '../../format';
import { activity, average, categories, valid, volume } from './activity';
import { latency } from './Performance';

const labels = { internal: 'Internal passed', external: 'External passed', failed: 'Failed' };
const format = (n: number) => n.toLocaleString('en-US');

export function ActivityChart({ checks, history }: { checks: CheckView[]; history: Uptime | null }) {
  const results = useCheckResults();
  const [selected, select] = useState<number | null>(null);
  if (!history) return <section className="card activity-panel skeleton" aria-label="Loading check activity"/>;
  const { bars, total } = activity(checks, history);
  const show = (bar?: typeof bars[number], key?: typeof categories[number]) => {
    const from = Date.parse(history.from);
    results.open({
      from: from + (bar?.start ?? 0) * history.bucketMs,
      to: bar ? from + bar.end * history.bucketMs : Date.parse(history.to),
      filter: key === 'failed' ? 'unavailable' : key ? 'passed' : 'completed',
      scope: key === 'failed' ? 'all' : key,
    });
  };
  const zoneShort = localStamp(Date.now()).slice(20);
  const current = selected == null ? total : bars[selected] ?? total;
  const time = (index: number) => clockTime(Date.parse(history.from)+index*history.bucketMs,history.bucketMs<60000);
  const range = (i: number) => time(bars[i].start) + ' – ' + time(bars[i].end);
  const max = 4 * Math.ceil(Math.max(1, ...bars.map(volume)) / 4);
  const maxMs = 4 * Math.ceil(Math.max(1, ...bars.map(b => average(b) ?? 0)) / 4);
  const x = (i: number) => (i + .5) * 100 / bars.length;
  const y = (ms: number) => 100 - ms * 100 / maxMs;
  const line = bars.map((bar,i) => {
    const ms = average(bar);
    if (ms == null) return '';
    return (i && valid(bars[i-1]) ? 'L' : 'M') + x(i) + ',' + y(ms);
  }).join(' ');

  return <section className="card activity-panel">
    <div className="activity-summary">
      <div className="row" data-tip={HELP.availability + ' Shows the hovered bar, or the whole window when nothing is hovered.'}><Pulse size={17}/> Availability</div>
      <strong>{volume(current) ? pct(valid(current) / volume(current)) : '—'}</strong>
      <div className="sample-count">{format(volume(current))} completed checks</div>
      <div className="activity-legend">
        {categories.map(key => <button type="button" onClick={() => show(selected == null ? undefined : bars[selected], key)} key={key} className={'row band-' + key}>
          <i/>{labels[key]}<b>{format(current[key])}</b>
        </button>)}
      </div>
    </div>
    <div className="activity-chart">
      <div className="row-wrap">
        <h2>Scheduled checks<Hint k="scheduledChecks" /></h2><span className="xs muted">Select a segment for details</span><span className="spacer"/>
        <span className="line-key" data-tip={HELP.avgResponse + ' Drawn as the dashed line.'}>Avg response <b>{latency(average(current))}</b></span>
      </div>
      <div className="bar-plot" onPointerLeave={() => select(null)}>
        {[0,1,2,3,4].map(i => <div className="tick" key={i} style={{ bottom:i*25+'%' }}>
          <span>{format(max*i/4)}</span><span>{maxMs*i/4} ms</span>
        </div>)}
        {bars.map((bar,i) => {
          const ms = average(bar);
          const focused = selected === i || (selected == null && i === bars.length-1);
          const label = range(i) + ' ' + viewerZone + ', ' + categories.map(k => labels[k] + ' ' + bar[k]).join(', ') + ', average ' + latency(ms);
          return <button key={i} aria-label={label} className={'column' + (focused ? ' focused' : '')}
            onPointerEnter={() => select(i)} onFocus={() => select(i)} onBlur={() => select(null)}
            onClick={e => show(bar, (e.target as HTMLElement).dataset.band as typeof categories[number])} onKeyDown={e => { if (e.key === 'Escape') { e.currentTarget.blur(); select(null); } }}>
            {categories.map(key => <span key={key} data-band={key} data-tip={range(i)+' '+zoneShort+'\n'+labels[key]+': '+bar[key]+' checks\nSelect to list them.'} className={'band-' + key} style={{height:100*bar[key]/max+'%'}}/>)}
            {ms != null && <i style={{top:y(ms)+'%'}}/>}
            <small>{time(bar.end).slice(0,5)}</small>
          </button>;
        })}
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden>
          <path d={line} fill="none" stroke="currentColor" strokeWidth="2.25" strokeDasharray="6 5" vectorEffect="non-scaling-stroke"/>
        </svg>
        {!volume(total) && <div className="plot-empty">Waiting for completed checks</div>}
      </div>
      <div className="row-wrap chart-footer">
        <span data-tip={HELP.localTime}>{selected != null && bars[selected] ? range(selected) : time(bars[0].start)+' – '+time(bars[bars.length-1].end)} {viewerZone}</span>
        <span className="spacer"/><a href="#/reports">View reports <ArrowUpRight size={14}/></a>
      </div>
    </div>
    {results.drawer}
  </section>;
}
