import { localStamp, viewerZone } from '../format';
import { useState } from 'react';
import { AlertTriangle, Boxes, CheckCircle2, ChevronRight, Clock3, Globe, Network, RefreshCw, Search, Siren } from 'lucide-react';
import { usePoll } from '../services/api';
import { dur, pct } from '../format';
import type { CheckView, Summary, Uptime } from '../types';
import { Alert, Card, Empty, HELP, Hint, Imp, Segmented, Skeleton, StatusBadge, StatusDot, Time, UptimeBar, UptimeLegend, go, incidentStatus } from '../components';
import { Performance, metrics, latency } from '../components/dashboard/Performance';

import { ActivityChart } from '../components/dashboard/ActivityChart';

const FAULT_LABEL: Record<string, string> = {
  schedule_gap: 'Missed scheduled checks',
  config_error: 'Monitor cannot run (configuration)',
  probe_error: 'Monitor could not be verified',
  delivery_blocked: 'Alerts cannot be delivered',
  delivery_exhausted: 'Alert delivery gave up after retries',
};

const IMP_ORDER = ['critical', 'high', 'medium', 'low', 'unassigned'];


const BUCKETS = 40;
const colors = ['var(--imp-critical)', 'var(--imp-high)', 'var(--imp-medium)', 'var(--internal)', 'var(--muted)'];
const rank = (m: CheckView) => ['down','config_error','pending','degraded','unknown','healthy','maintenance','disabled'].indexOf(m.stale && m.status === 'healthy' ? 'unknown' : m.status);

export function Overview({ summary, reload, error }: { summary: Summary | null; reload: () => Promise<void>; error: string | undefined }) {
  const [minutes, setMinutes] = useState(10);
  const [scope, setScope] = useState('all');
  const [importance, setImportance] = useState('');
  const [query, setQuery] = useState('');
  const [health, setHealth] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const monitors = usePoll<{ items: CheckView[] }>('/checks');
  const trend = usePoll<Uptime>('/uptime?minutes=' + minutes + '&buckets=' + BUCKETS);
  const checks = monitors.data?.items;
  const problem = error || monitors.error?.message || trend.error?.message;
  if (!summary || !checks) return problem ? <Alert tone="down" title="Unable to load dashboard">{problem}</Alert> : <Skeleton rows={6} />;
  const history = trend.data?.bucketMs === minutes * 60_000 / BUCKETS ? trend.data : null;
  const incidents = summary.activeIncidents;
  const blocked = summary.failedNotifications.filter(j => ['blocked','exhausted'].includes(j.state));
  const active = checks.filter(m => m.enabled);
  const healthy = active.filter(m => m.status === 'healthy' && !m.stale);
  const attention = active.filter(m => rank(m) < 5);
  const groups = IMP_ORDER.map((name,i) => ({
    name, color: colors[i], count: checks.filter(m => m.importance === name).length
  }));
  const visible = checks.filter(m =>
    (scope === 'all' || m.scope === scope) && (!importance || m.importance === importance) &&
    (!health || (health === 'healthy' ? healthy : attention).includes(m)) &&
    [m.service,m.operation,m.cluster,m.owner,m.id].join(' ').toLowerCase().includes(query.trim().toLowerCase())
  ).sort((a,b) => rank(a)-rank(b) || IMP_ORDER.indexOf(a.importance)-IMP_ORDER.indexOf(b.importance) || a.service.localeCompare(b.service));
  function showGroup(imp = '', status = '') {
    setImportance(imp);
    setHealth(status);
    setQuery('');
    setScope('all');
    document.getElementById('inventory')?.scrollIntoView({block:'start'});
  }
  async function refresh() {
    setRefreshing(true);
    await Promise.all([reload(), monitors.reload(), trend.reload()]);
    setRefreshing(false);
  }
  const internal = checks.filter(m => m.scope === 'internal').length;
  const failing = attention.filter(m => ['down','pending','config_error'].includes(m.status)).length;
  const slow = attention.filter(m => m.status === 'degraded').length;
  return (
    <div className="dashboard num">
      <div className="row-wrap dash-heading">
        <h1>API health <span>overview</span></h1>
        <span className="spacer"/>
        <div className="row-wrap">
          <span className="small muted" data-tip={HELP.localTime + (summary.timeZone && summary.timeZone !== viewerZone ? `\nServer time zone: ${summary.timeZone} (used for alert emails).` : '')}>Updated {localStamp(summary.serverTime)}</span>
          <label className="range" data-tip={HELP.window}><Clock3 size={15}/>
            <select aria-label="History window" value={minutes} onChange={e => setMinutes(Number(e.target.value))}>
              <option value={10}>Last 10 min</option><option value={60}>Last hour</option><option value={360}>Last 6 hours</option><option value={1440}>Last 24 hours</option>
            </select>
          </label>
          <button className="btn" disabled={refreshing} onClick={refresh} aria-label="Refresh dashboard" data-tip={HELP.refresh}><RefreshCw size={15} className={refreshing ? 'rotating' : ''}/></button>
        </div>
      </div>
      {problem && <Alert tone="warn" title="Some dashboard data may be out of date">{problem}. Retrying automatically.</Alert>}
      {!summary.scheduler.healthy && (
        <Alert tone="down" title="The scheduler has stopped.">
          Last heartbeat <Time iso={summary.scheduler.heartbeatAt} />. Monitors are not running and the results shown are old.
        </Alert>
      )}
      {blocked.length > 0 && (
        <Alert tone="down" title={`${blocked.length} alert email${blocked.length > 1 ? 's' : ''} could not be delivered`}>
          On-call may not have been told. <a href="#/settings/notifications">Review email delivery</a>.
        </Alert>
      )}
      {summary.monitoringFaults.length > 0 && (
        <Alert tone="warn" title="Monitoring faults">
          <ul>
            {summary.monitoringFaults.slice(0, 5).map((f) => (
              <li key={f.id}>
                <strong>{FAULT_LABEL[f.kind] ?? f.kind}</strong>
                {f.checkId && (
                  <>
                    {' '}
                    – <a href={`#/monitors/${encodeURIComponent(f.checkId)}`}>{f.checkId}</a>
                  </>
                )}
                : {f.detail} <span className="muted">(<Time iso={f.openedAt} />)</span>
              </li>
            ))}
          </ul>
        </Alert>
      )}


      <div className="stats">
        {[
          {label:'Total APIs', help:'Every monitored API, including paused ones. Select to list them.', value:checks.length, icon:Boxes, tone:'accent', foot:internal+' internal · '+(checks.length-internal)+' external', action:()=>showGroup()},
          {label:'Healthy', help:HELP.healthy + ' The percentage counts enabled APIs only.', value:healthy.length, icon:CheckCircle2, tone:'ok', foot: active.length ? pct(healthy.length/active.length,1)+' of enabled APIs' : 'No enabled APIs', action:()=>showGroup('', 'healthy')},
          {label:'Needs attention', help:'APIs that are failing, slow (degraded), misconfigured or without recent data. Select to list them.', value:attention.length, icon:AlertTriangle, tone:'warn', foot:failing+' failing · '+slow+' degraded' + (attention.length > failing + slow ? ' · '+(attention.length-failing-slow)+' unverified' : ''), action:()=>showGroup('', 'attention')},
          {label:'Active incidents', help:HELP.incidents + ' Unacknowledged means nobody has taken ownership yet.', value:incidents.length, icon:Siren, tone:'down', foot:incidents.filter(i=>!i.acknowledgedAt).length+' unacknowledged', action:()=>go('/incidents')}
        ].map(({label,help,value,icon:Icon,tone,foot,action}) =>
          <button key={label} className="card stat" style={{color:'var(--'+tone+')'}} onClick={action} data-tip={help}>
            <span className="row"><Icon size={18}/><span>{label}</span></span>
            <strong>{value}</strong><small>{foot}</small>
          </button>)}
      </div>
      <ActivityChart checks={checks} history={history}/>
      <div className="charts">
        <Performance checks={checks} history={history}/>
        <section className="card priority">
          <h2>APIs by importance<Hint text="How many APIs carry each business importance. Importance decides how quickly alerts are sent and escalated. Select a group to list its APIs." /></h2>
          <div className="breakdown">
            <button className="ring" aria-label="View all APIs" onClick={()=>showGroup()}>
              <svg viewBox="0 0 120 120" aria-hidden>
                <circle cx="60" cy="60" r="50" stroke="var(--surface-3)"/>
                {groups.map(({count,name,color},i) => {
                  if (!count) return null;
                  const share = 100 * count/checks.length;
                  const arc = share === 100 ? 100 : share - Math.min(.85,share/4);
                  const offset = groups.slice(0,i).reduce((n,g)=>n+g.count,0)*100/checks.length;
                  return <circle key={name} cx="60" cy="60" r="50" stroke={color} pathLength="100" strokeDasharray={arc+' '+(100-arc)} strokeDashoffset={-offset}/>;
                })}
              </svg>
              <strong>{checks.length}</strong><span>Total APIs</span>
            </button>
            <div className="groups">{groups.map(g => <button className="row" key={g.name} onClick={()=>showGroup(g.name)} data-tip={(HELP as Record<string,string>)['imp-'+g.name]}>
              <i style={{background:g.color}}/>{g.name}<b>{g.count}</b>
            </button>)}</div>
          </div>
        </section>
      </div>
      {incidents.length > 0 && (
        <Card title="Active incidents" flush actions={<a className="btn btn-sm" href="#/incidents">All incidents</a>}>
            <ul className="list">
              {incidents.map((i) => (
                <li key={i.id} className="link" onClick={() => go(`/incidents/${i.id}`)}>
                  <StatusDot status={incidentStatus(i) === 'open' ? 'down' : 'degraded'} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <a href={`#/incidents/${i.id}`} className="strong" style={{ color: 'var(--text)' }} onClick={(e) => e.stopPropagation()}>
                      {i.service} – {i.operation}
                    </a>
                    <div className="small muted truncate">
                      {i.cluster} · {i.kind === 'degraded' ? 'Slow responses' : (i.reasonCode ?? 'Failure')} · {i.detail}
                    </div>
                  </div>
                  <Imp value={i.importance} />
                  <StatusBadge status={incidentStatus(i)} />
                  <span className="small muted nowrap" data-tip={'Open for this long. Opened ' + localStamp(i.openedAt)}>{dur(Date.parse(summary.serverTime) - Date.parse(i.openedAt))}</span>
                </li>
              ))}
            </ul>
        </Card>
      )}
      <section className="card" id="inventory">
        <div className="row-wrap inventory-controls">
          <h2>API monitors <small>{visible.length}</small></h2>
          <span data-tip={HELP.scope}><Segmented label="Scope" value={scope} onChange={setScope} items={['all','internal','external'].map(id=>({id,label:id}))}/></span>
          <span className="spacer"/>
          <label className="lookup"><Search size={15}/><input type="search" placeholder="Search APIs" aria-label="Search APIs" value={query} onChange={e=>setQuery(e.target.value)}/></label>
          <select aria-label="Importance" value={importance} onChange={e=>setImportance(e.target.value)}>
            <option value="">Importance</option>{IMP_ORDER.map(i=><option key={i} value={i}>{i[0].toUpperCase()+i.slice(1)}</option>)}
          </select>
          <select aria-label="Health" value={health} onChange={e=>setHealth(e.target.value)}>
            <option value="">All statuses</option><option value="healthy">Healthy</option><option value="attention">Needs attention</option>
          </select>
        </div>
        {!visible.length ? <Empty title={checks.length ? 'No matching APIs' : 'No monitors yet'}>
          {checks.length ? <button className="btn" onClick={()=>showGroup()}>Clear filters</button> : <a href="#/monitors/new">Add a monitor</a>}
        </Empty> : <div className="table-wrap">
          <table className="table"><thead><tr>
            <th data-tip="Service and the operation being checked, with its cluster.">API / Service</th>
            <th data-tip={HELP.internal + ' ' + HELP.external}>Scope</th>
            <th data-tip="Business importance. Decides how fast alerts go out and escalate.">Importance</th>
            <th data-tip="Current health from the latest scheduled checks. Hover a badge for its meaning.">Status</th>
            <th data-tip={HELP.avgResponse + ' Covers the selected window.'}>Avg latency</th>
            <th data-tip={HELP.availability + ' Covers the selected window.'}>Availability</th>
            <th data-tip="One block per time slice in the selected window, oldest on the left. Hover a block for its time and result.">History · {minutes<60 ? minutes+'m' : minutes/60+'h'}</th><th/>
          </tr></thead><tbody>
          {visible.map(m=>{
            const path = '/monitors/'+encodeURIComponent(m.id);
            const buckets = history?.buckets[m.id];
            const stats = metrics(buckets ?? []);
            return <tr key={m.id} className="clickable" onClick={()=>go(path)}>
              <td><a href={'#'+path} className="cell-title" onClick={e=>e.stopPropagation()}>{m.service}</a>
                <div className="cell-sub truncate" title={m.operation+' · '+m.cluster}>{m.operation} · {m.cluster}</div></td>
              <td><span className={'row '+m.scope} data-tip={HELP[m.scope]}>{m.scope==='internal'? <Network size={15}/> : <Globe size={15}/>}{m.scope}</span></td>
              <td><Imp value={m.importance}/></td>
              <td><StatusBadge status={m.status}/>{m.stale && m.enabled && <div className="xs" data-tip={HELP.stale}>Stale data</div>}</td>
              <td>{latency(stats.ms)}</td><td>{stats.available == null ? '—' : pct(stats.available)}</td>
              <td>{history && <UptimeBar check={m.id} compact buckets={buckets} to={history.to} bucketMs={history.bucketMs}/>}</td>
              <td><ChevronRight size={15}/></td>
            </tr>;
          })}
          </tbody></table>
        </div>}
        {visible.length > 0 && <div className="card-foot"><UptimeLegend/></div>}
        <div className="card-foot small muted row-wrap"><span data-tip={HELP.disabled + ' ' + HELP.maintenance}>{checks.length-active.length} paused · {summary.counts.maintenance ?? 0} in maintenance</span>
          <span className="spacer"/><a href="#/settings/notifications" data-tip={HELP.alertEmails}>Alert emails (24h) · {summary.notifications24h.sent} sent · {summary.notifications24h.failed} failed · {summary.pendingNotifications} queued</a>
        </div>
      </section>
    </div>
  );
}
