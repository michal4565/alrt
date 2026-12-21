import { localStamp, clockTime, viewerZone } from '../format';
import { useCheckResults } from '../components/dashboard/CheckResults';
import { useMemo, useState } from 'react';
import { ArrowUpRight, Box, ChevronRight, Globe, Hexagon, Network, RefreshCw, Search } from 'lucide-react';
import { canOperate, errorText, post, usePoll, type Me } from '../services/api';
import { ApiMap3D, Honeycomb, Spark, StackedBars, TimeChart, fmtMs, fmtPct, fmtRate, type Tower } from '../components/Telemetry';
import { Evidence } from '../components/Evidence';
import { dur } from '../format';
import type { CheckView, Diagnostics, Live, Problem, Summary, Usage } from '../types';
import { Alert, Drawer, HELP, Hint, Imp, Skeleton, StatusBadge, Time, go, useToast, type HelpKey } from '../components';

const IMP = ['critical', 'high', 'medium', 'low', 'unassigned'];
const IMP_COLOR: Record<string, string> = { critical: 'var(--imp-critical)', high: 'var(--imp-high)', medium: 'var(--imp-medium)', low: 'var(--imp-low)', unassigned: 'var(--muted)' };

const FAULT_LABEL: Record<string, string> = {
  schedule_gap: 'Missed scheduled checks',
  config_error: 'Monitor cannot run (configuration)',
  probe_error: 'Monitor could not be verified',
  delivery_blocked: 'Alerts cannot be delivered',
  delivery_exhausted: 'Alert delivery gave up after retries',
};

/** Severity used on the dashboard: critical = failing, warning = slow or unverified. */
export function health(m: CheckView): 'critical' | 'warning' | 'healthy' | 'off' {
  if (!m.enabled || m.status === 'disabled' || m.status === 'maintenance') return 'off';
  if (['down', 'config_error'].includes(m.status)) return 'critical';
  if (['degraded', 'pending', 'unknown'].includes(m.status) || m.stale) return 'warning';
  return 'healthy';
}
const HEALTH_COLOR = { critical: 'var(--down)', warning: 'var(--warn)', healthy: 'var(--ok)', off: 'var(--muted)' };
const HEALTH_LABEL = { critical: 'Critical', warning: 'Warning', healthy: 'Healthy', off: 'Paused' };

type Metric = 'latency' | 'traffic' | 'errors' | 'importance';
const METRIC_LABEL: Record<Metric, string> = { latency: 'Response time (p95)', traffic: 'Traffic', errors: 'Error rate', importance: 'Importance' };
const WINDOWS = [
  { m: 15, label: '15m' },
  { m: 60, label: '1h' },
  { m: 360, label: '6h' },
  { m: 1440, label: '24h' },
];

type ResultRow = { scheduledAt: string; outcome: string; durationMs: number | null; httpStatus: number | null; detail: string | null; diagnostics: Diagnostics | null };

export function Operations({ summary, reload, error, me }: { summary: Summary | null; reload: () => Promise<void>; error: string | undefined; me: Me | null }) {
  const results = useCheckResults();
  const [status, setStatus] = useState('');
  const [sort, setSort] = useState('');
  function services(status = '', order = '', importance = '') {
    setStatus(status);
    setSort(order);
    setImp(importance);
    setQuery('');
    document.getElementById('services')?.scrollIntoView({ block:'start' });
  }
  const [minutes, setMinutes] = useState(60);
  const [scope, setScope] = useState<'all' | 'internal' | 'external'>('all');
  const [metric, setMetric] = useState<Metric>('latency');
  const [view, setView] = useState<'3d' | 'hex'>('3d');
  const [query, setQuery] = useState('');
  const [imp, setImp] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const monitors = usePoll<{ items: CheckView[] }>('/checks', 10_000);
  const live = usePoll<Live>(`/dashboard/live?minutes=${minutes}&buckets=60&scope=${scope}`, 15_000);
  const usage = usePoll<Usage>(`/usage?minutes=${minutes}&buckets=30`, 30_000);
  const problems = usePoll<{ items: Problem[] }>('/problems', 10_000);

  const all = monitors.data?.items;
  const checks = useMemo(() => (all ?? []).filter((m) => scope === 'all' || m.scope === scope), [all, scope]);
  const problem = error || monitors.error?.message;
  if (!summary || !all) return problem ? <Alert tone="down" title="Unable to load the dashboard">{problem}</Alert> : <Skeleton rows={8} />;

  const L = live.data?.scope === scope && live.data.bucketMs === minutes * 1000 ? live.data : null;
  function openBucket(i: number, name?: string) {
    if (!L) return;
    const from = Date.parse(L.series[i].t);
    const filter = name === 'Failed' ? 'failed' : name === 'Slow' ? 'slow' : name === 'OK' ? 'ok' : name === 'response' ? 'response' : 'all';
    results.open({ from, to:from + L.bucketMs, filter, scope });
  }
  const U = usage.data;
  const times = L?.series.map((s) => s.t) ?? [];
  const counts = { critical: 0, warning: 0, healthy: 0, off: 0 };
  for (const m of checks) counts[health(m)]++;
  const internal = checks.filter((m) => m.scope === 'internal').length;
  const ids = new Set(checks.map((c) => c.id));
  const incidents = summary.activeIncidents.filter((i) => ids.has(i.checkId));
  const unacked = incidents.filter((i) => !i.acknowledgedAt).length;
  const blocked = summary.failedNotifications.filter((j) => ['blocked', 'exhausted'].includes(j.state));

  // Fleet series
  const failingSeries = L?.series.map((s) => s.fail + s.error) ?? [];
  const okSeries = L?.series.map((s) => s.ok) ?? [];
  const p95 = L?.series.map((s) => s.p95) ?? [];
  const p50 = L?.series.map((s) => s.p50) ?? [];
  const inScope = U ? Object.entries(U.items).filter(([k]) => ids.has(k)) : [];
  const trafficSeries = sumSeries(inScope.map(([, v]) => v.rate));
  const errorSeries = sumSeries(inScope.map(([, v]) => v.errors));
  const errRatioSeries = trafficSeries.map((v, i) => (v ? (errorSeries[i] ?? 0) / v : null));
  const lastOf = (a: (number | null)[]) => [...a].reverse().find((v) => v != null) ?? null;
  const totalReq = trafficSeries.reduce<number>((s, v) => s + (v ?? 0), 0);
  const totalErr = errorSeries.reduce<number>((s, v) => s + (v ?? 0), 0);
  const perBucket = U ? U.bucketMs / 60_000 : 1;
  const avail = L?.availability ?? [];
  const availVals = avail.map((a) => a.a);
  const availKnown = availVals.filter((x): x is number => x != null);
  const availMean = availKnown.length ? availKnown.reduce((a, b) => a + b, 0) / availKnown.length : null;
  const errNow = totalReq ? totalErr / totalReq : null;

  // Map towers
  const p95Of = (m: CheckView) => L?.monitors[m.id]?.p95Ms ?? null;
  const rateOf = (m: CheckView) => U?.items[m.id]?.current ?? null;
  const errOf = (m: CheckView) => U?.items[m.id]?.errorRatio ?? L?.monitors[m.id]?.failRatio ?? null;
  const maxP95 = Math.max(1, ...checks.map((m) => p95Of(m) ?? 0));
  const maxRate = Math.max(0.0001, ...checks.map((m) => rateOf(m) ?? 0));
  const filtered = checks.filter((m) => (!imp || m.importance === imp) && match(m, query));
  const towers: Tower[] = filtered.map((m) => {
    const h = health(m);
    let height = 0.05;
    if (metric === 'latency') height = Math.sqrt((p95Of(m) ?? 0) / maxP95);
    if (metric === 'traffic') height = Math.sqrt((rateOf(m) ?? 0) / maxRate);
    if (metric === 'errors') height = Math.min(1, Math.sqrt(errOf(m) ?? 0));
    if (metric === 'importance') height = [1, 0.72, 0.5, 0.32, 0.16][IMP.indexOf(m.importance)] ?? 0.16;
    return {
      id: m.id,
      label: m.service,
      sub: `${m.operation} · ${HEALTH_LABEL[h]}`,
      row: m.importance,
      group: m.scope,
      height: Math.max(0.04, height),
      color: IMP_COLOR[m.importance],
      alert: h === 'critical',
      muted: h === 'off',
      tip: (
        <>
          <div className="row" style={{ gap: 6 }}>
            <i className="dot-sm" style={{ background: HEALTH_COLOR[h] }} />
            <strong>{m.service}</strong>
          </div>
          <div className="xs muted">
            {m.operation} · {m.cluster}
          </div>
          <div className="tip-grid">
            <span>Status</span>
            <b>{HEALTH_LABEL[h]}</b>
            <span>Importance</span>
            <b style={{ color: IMP_COLOR[m.importance] }}>{m.importance}</b>
            <span>Scope</span>
            <b>{m.scope}</b>
            <span>p95 · 95% at or below</span>
            <b>{fmtMs(p95Of(m))}</b>
            <span data-tip={HELP.traffic}>Traffic</span>
            <b>{U?.items[m.id]?.mapped === false ? 'not mapped' : `${fmtRate(rateOf(m))}/min`}</b>
            <span>Errors</span>
            <b>{fmtPct(errOf(m))}</b>
          </div>
        </>
      ),
    };
  });

  const tableRows = filtered.filter(m => !status || health(m) === status).sort((a, b) =>
    sort === 'Requests' ? (rateOf(b) ?? -1) - (rateOf(a) ?? -1) :
    sort === 'Error rate' ? (U?.items[b.id]?.errorRatio ?? -1) - (U?.items[a.id]?.errorRatio ?? -1) : sev(a) - sev(b) || IMP.indexOf(a.importance) - IMP.indexOf(b.importance) || a.service.localeCompare(b.service));
  const probs = (problems.data?.items ?? []).filter((p) => ids.has(p.check.id));

  async function refresh() {
    setRefreshing(true);
    await Promise.all([reload(), monitors.reload(), live.reload(), usage.reload(), problems.reload()]);
    setRefreshing(false);
  }

  return (
    <div className="ops num">
      <header className="ops-head">
        <div>
          <h1>Operations</h1>
          <p className="small muted">
            {checks.length} APIs · {internal} internal · {checks.length - internal} external · times in {viewerZone}
            <Hint k="localTime" />
          </p>
        </div>
        <span className="spacer" />
        <div className="seg" role="group" aria-label="Scope" data-tip={HELP.scope}>
          {(['all', 'internal', 'external'] as const).map((s) => (
            <button key={s} type="button" aria-pressed={scope === s} onClick={() => setScope(s)}>
              {s === 'internal' && <Network size={13} />}
              {s === 'external' && <Globe size={13} />}
              {s === 'all' ? 'All APIs' : s[0].toUpperCase() + s.slice(1)}
            </button>
          ))}
        </div>
        <div className="seg" role="group" aria-label="Time window" data-tip={HELP.window}>
          {WINDOWS.map((w) => (
            <button key={w.m} type="button" aria-pressed={minutes === w.m} onClick={() => setMinutes(w.m)}>
              {w.label}
            </button>
          ))}
        </div>
        <button className="btn btn-icon" disabled={refreshing} onClick={refresh} aria-label="Refresh now" data-tip={HELP.refresh}>
          <RefreshCw size={15} className={refreshing ? 'rotating' : ''} />
        </button>
      </header>

      {!summary.scheduler.healthy && (
        <Alert tone="down" title="The scheduler has stopped">
          Last heartbeat <Time iso={summary.scheduler.heartbeatAt} />. Monitors are not running; the values below are old.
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
            {summary.monitoringFaults.slice(0, 4).map((f) => (
              <li key={f.id}>
                <strong>{FAULT_LABEL[f.kind] ?? f.kind}</strong>
                {f.checkId && (
                  <>
                    {' '}– <a href={`#/monitors/${encodeURIComponent(f.checkId)}`}>{f.checkId}</a>
                  </>
                )}
                : {f.detail}
              </li>
            ))}
          </ul>
        </Alert>
      )}

      <section className="kpis" aria-label="Fleet status">
        <Kpi help="Every API monitored in the selected scope, including paused ones. Select to list them." label="Total APIs" value={checks.length} foot={`${internal} internal · ${checks.length - internal} external`} onClick={() => services()} />
        <Kpi help={HELP.healthy + ' The percentage excludes paused monitors. The line shows passed checks over the window.'} onClick={() => services('healthy')} label="Healthy" value={counts.healthy} tone="ok" foot={checks.length - counts.off ? `${fmtPct(counts.healthy / (checks.length - counts.off), 1)} of active APIs` : 'no active APIs'} spark={okSeries} />
        <Kpi help={HELP.warning + ' Select to list them.'} onClick={() => services('warning')} label="Warning" value={counts.warning} tone="warn" foot="slow, pending or unverified" />
        <Kpi help={HELP.critical + ' The line shows failed checks over the window.'} onClick={() => services('critical')} label="Critical" value={counts.critical} tone="down" foot="failing now" spark={failingSeries} />
        <Kpi help={HELP.incidents + ' "Not acknowledged" means nobody has taken ownership yet.'} label="Open incidents" value={incidents.length} tone={incidents.length ? 'down' : undefined} foot={`${unacked} not acknowledged`} onClick={() => go('/incidents')} />
        <Kpi help={HELP.alertEmails} label="Alert emails · 24h" value={summary.notifications24h.sent} foot={`${summary.notifications24h.failed} failed · ${summary.pendingNotifications} queued`} onClick={() => go('/settings/notifications')} />
      </section>

      <section className="ops-grid map-row">
        <div className="panel">
          <div className="panel-head">
            <h2>API map<Hint text={view === '3d' ? HELP.map3d : HELP.mapHex} /></h2>
            <span className="panel-sub">{view === '3d' ? `height: ${METRIC_LABEL[metric].toLowerCase()} · colour: importance · drag to turn` : 'grouped by importance · colour: importance'}</span>
            <span className="spacer" />
            {view === '3d' && (
              <select className="select select-sm" aria-label="Bar height" data-tip={HELP.mapMetric} value={metric} onChange={(e) => setMetric(e.target.value as Metric)}>
                {(Object.keys(METRIC_LABEL) as Metric[]).map((k) => (
                  <option key={k} value={k}>
                    {METRIC_LABEL[k]}
                  </option>
                ))}
              </select>
            )}
            <div className="seg seg-sm" role="group" aria-label="Map style">
              <button type="button" aria-pressed={view === '3d'} onClick={() => setView('3d')} data-tip="3D towers: height shows the chosen metric.">
                <Box size={13} /> 3D
              </button>
              <button type="button" aria-pressed={view === 'hex'} onClick={() => setView('hex')} data-tip="Flat honeycomb: every API as one cell, grouped by importance. Easier to scan with many APIs.">
                <Hexagon size={13} /> Hex
              </button>
            </div>
          </div>
          {view === '3d' ? <ApiMap3D towers={towers} rows={IMP} onSelect={setSelected} selected={selected} height={392} /> : <Honeycomb towers={towers} rows={IMP} onSelect={setSelected} />}
          <div className="map-legend">
            {IMP.map(key => (
              <button type="button" key={key} onClick={() => services('', '', key)} data-tip={HELP[`imp-${key}` as HelpKey] + ' Select to list these APIs.'}>
                <i style={{ background: IMP_COLOR[key] }} />
                {key} <b>{filtered.filter(m => m.importance === key).length}</b>
              </button>
            ))}
            <span className="spacer" />
            <span className="xs muted">Flashing = failing · Select an API for details</span>
          </div>
        </div>
        <div className="panel alerts-panel">
          <div className="panel-head">
            <h2>Active alerts<Hint k="activeAlerts" /></h2>
            <span className={`pill ${probs.length ? 'down' : 'ok'}`}>{probs.length}</span>
            <span className="spacer" />
            <a className="small row" style={{ gap: 3 }} href="#/incidents">
              Incidents <ArrowUpRight size={12} />
            </a>
          </div>
          {probs.length === 0 ? (
            <div className="all-clear">
              <span className="all-clear-ring" />
              <strong>All monitored APIs are answering</strong>
              <span className="small muted">Nothing needs attention right now.</span>
            </div>
          ) : (
            <ul className="alert-list">
              {probs.map((p) => {
                const hh = health(p.check);
                const why = p.lastFailure?.httpStatus ? `HTTP ${p.lastFailure.httpStatus}` : p.lastFailure?.diagnostics?.errno ?? null;
                return (
                  <li key={p.check.id}>
                    <button type="button" onClick={() => setSelected(p.check.id)} className={selected === p.check.id ? 'on' : ''}>
                      <span className="alert-stripe" style={{ background: IMP_COLOR[p.check.importance] }} />
                      <span className="alert-main">
                        <span className="alert-top">
                          <strong className="truncate">{p.check.service}</strong>
                          <span className={`sev ${hh}`}>{HEALTH_LABEL[hh]}</span>
                          <span className="spacer" />
                          <span className="xs muted nowrap" data-tip={p.since ? `Problem started ${localStamp(p.since)}` : undefined}>{p.since ? dur(Date.parse(summary.serverTime) - Date.parse(p.since)) : ''}</span>
                        </span>
                        <span className="xs muted truncate">
                          {p.check.operation} · {p.check.scope} · <span style={{ color: IMP_COLOR[p.check.importance] }}>{p.check.importance}</span>
                        </span>
                        <span className="small alert-why truncate">
                          {why && <b className="mono">{why}</b>} {p.lastFailure?.detail ?? p.check.lastReason ?? p.check.status}
                        </span>
                        <span className="beads" aria-label="Last 30 results" data-tip="Last 30 scheduled checks, oldest on the left. Green passed, amber slow, red failed, grey could not be verified.">
                          {p.recent.map((o, i) => (
                            <i key={i} className={o} />
                          ))}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>

      <section className="ops-grid stats-row">
        <StatPanel onClick={() => services('', 'Requests')} help={HELP.requests} title="Requests" value={fmtRate(lastOf(trafficSeries))} unit="/min" sub={U ? `${fmtRate(totalReq * perBucket)} in window · ${U.sourceName}` : 'loading'} values={trafficSeries} color="var(--chart-1)" note={U?.error ? `Traffic source unavailable: ${U.error}` : undefined} />
        <StatPanel onClick={() => services('', 'Error rate')} help={HELP.errorRate + ' Amber above 1%, red above 5%.'} title="Error rate" value={fmtPct(errNow)} sub={U ? `${fmtRate(totalErr * perBucket)} errors in window` : 'loading'} values={errRatioSeries} color="var(--ok)" tone={errNow == null ? undefined : errNow > 0.05 ? 'down' : errNow > 0.01 ? 'warn' : 'ok'} />
        <StatPanel onClick={() => L && results.open({from:Date.parse(L.from), to:Date.parse(L.serverTime), scope, filter:"response"})} help={HELP.p95 + ' ' + HELP.p50} title="Response time p95" value={fmtMs(lastOf(p95))} sub={`median ${fmtMs(lastOf(p50))} · measured by Pulse`} values={p95} color="var(--chart-3)" />
        <StatPanel onClick={() => L && results.open({from:Date.parse(L.serverTime)-86400000, to:Date.parse(L.serverTime), scope, filter:avail.some(a => a.failing) ? "unavailable" : "completed"})} help={HELP.availability + ' Amber below 99.9%, red below 99%. Select to list the checks.'} title="Availability · 24h" value={fmtPct(availMean, 2)} sub={`${avail.filter((a) => a.failing > 0).length} of 48 half-hours had failures`} values={availVals} color="var(--ok)" tone={availMean == null ? undefined : availMean < 0.99 ? 'down' : availMean < 0.999 ? 'warn' : 'ok'} min={Math.min(0.95, ...availKnown)} max={1} />
      </section>

      <section className="ops-grid charts-row">
        <div className="panel">
          <div className="panel-head">
            <h2>Response time<Hint text={HELP.p95 + ' ' + HELP.p50} /></h2>
            <span className="panel-sub">Select a time to see successful checks</span>
          </div>
          <TimeChart onPick={i => openBucket(i, "response")}
            times={times}
            format={fmtMs}
            series={[
              { name: 'p95', color: 'var(--chart-3)', values: p95 },
              { name: 'p50', color: 'var(--chart-1)', values: p50 },
            ]}
          />
        </div>
        <div className="panel">
          <div className="panel-head">
            <h2>Check results<Hint k="checkResults" /></h2>
            <span className="panel-sub">Select a segment · {L ? dur(L.bucketMs) : null}</span>
          </div>
          <StackedBars onPick={openBucket}
            times={times}
            stacks={[
              { name: 'OK', color: 'var(--ok)', values: L?.series.map((s) => s.ok) ?? [] },
              { name: 'Slow', color: 'var(--warn)', values: L?.series.map((s) => s.slow) ?? [] },
              { name: 'Failed', color: 'var(--down)', values: L?.series.map((s) => s.fail + s.error) ?? [] },
            ]}
          />
        </div>
        <div className="panel">
          <div className="panel-head">
            <h2>Busiest APIs<Hint k="busiest" /></h2>
            <span className="panel-sub">{U?.source === 'prometheus' ? U.sourceName : 'Pulse checks (no traffic source set)'}</span>
          </div>
          <TopTraffic checks={checks} usage={U} onSelect={setSelected} />
        </div>
      </section>

      <section className="panel avail-panel">
        <div className="panel-head">
          <h2>Availability, last 24 hours<Hint k="availabilityStrip" /></h2>
          <span className="panel-sub">Select a 30-minute interval to see checks</span>
        </div>
        <div className="avail-bars">
          {avail.map((a) => (
            <button type="button" key={a.t} onClick={() => results.open({from: Date.parse(a.t), to: Date.parse(a.t)+1800000, scope, filter:a.failing ? 'unavailable' : 'completed'})} className={a.a == null ? 'none' : a.a >= 0.999 ? 'ok' : a.a >= 0.98 ? 'warn' : 'down'} data-tip={`${localStamp(a.t)} – ${clockTime(Date.parse(a.t)+1800000)} · ${a.a == null ? 'no data' : fmtPct(a.a, 2)}${a.failing ? ` · ${a.failing} API(s) failing` : ''}\nSelect to list the checks in this half hour.`} aria-label={`${localStamp(a.t)} availability ${a.a == null ? 'no data' : fmtPct(a.a, 2)}`} />
          ))}
        </div>
        <div className="avail-axis xs muted">
          <span>{clockTime(avail[0]?.t)}</span>
          <span>{clockTime(avail[24]?.t)}</span>
          <span>now</span>
        </div>
      </section>

      <section className="panel" id="services">
        <div className="panel-head">
          <h2>Services<Hint text="Every API in scope with its live numbers. Sorted by health, then importance. Select a row for full details and the last error." /></h2>
          {(status || sort) && <button className="btn btn-sm" onClick={() => services()}>{status || sort + ' (highest first)'} ×</button>}
          <span className="pill">{tableRows.length}</span>
          <span className="spacer" />
          <div className="chips" role="group" aria-label="Importance" data-tip="Filter by business importance.">
            {['', ...IMP].map((i) => (
              <button key={i || 'all'} type="button" aria-pressed={imp === i} onClick={() => setImp(i)} style={i ? ({ '--c': IMP_COLOR[i] } as React.CSSProperties) : undefined}>
                {i ? <i /> : null}
                {i || 'All'}
              </button>
            ))}
          </div>
          <label className="lookup">
            <Search size={14} />
            <input type="search" placeholder="Filter APIs" aria-label="Filter APIs" value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
        </div>
        <div className="table-wrap">
          <table className="table svc">
            <thead>
              <tr>
                <th data-tip="Service and operation being checked, with its cluster. The icon shows internal or external.">API</th>
                <th data-tip="Business importance. Decides how fast alerts go out and escalate.">Importance</th>
                <th data-tip="Current health from the latest scheduled checks. Hover a badge for its meaning.">Status</th>
                <th className="right" data-tip={HELP.p95}>p95</th>
                <th data-tip="Response time trend over the selected window.">Response time</th>
                <th className="right" data-tip={HELP.errorRate}>Errors</th>
                <th data-tip="Error rate trend over the selected window.">Error ratio</th>
                <th className="right" data-tip={HELP.traffic}>Rate</th>
                <th data-tip="Traffic trend over the selected window.">Traffic</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {tableRows.map((m) => {
                const lm = L?.monitors[m.id];
                const um = U?.items[m.id];
                const h = health(m);
                const er = um?.errorRatio ?? lm?.failRatio ?? null;
                return (
                  <tr key={m.id} className="clickable" onClick={() => setSelected(m.id)}>
                    <td>
                      <div className="row" style={{ gap: 9 }}>
                        <i className="dot-sm" style={{ background: HEALTH_COLOR[h] }} />
                        <div style={{ minWidth: 0 }}>
                          <div className="cell-title truncate">{m.service}</div>
                          <div className="cell-sub truncate row" style={{ gap: 4 }}>
                            {m.scope === 'internal' ? <Network size={11} /> : <Globe size={11} />} {m.operation} · {m.cluster}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td>
                      <Imp value={m.importance} />
                    </td>
                    <td>
                      <StatusBadge status={m.status} />
                    </td>
                    <td className="right mono">{fmtMs(lm?.p95Ms)}</td>
                    <td className="spark-cell">
                      <Spark values={lm?.latency ?? []} color="var(--chart-3)" />
                    </td>
                    <td className={`right mono ${(er ?? 0) > 0.05 ? 'text-down' : ''}`}>{fmtPct(er)}</td>
                    <td className="spark-cell">
                      <Spark values={um && um.rate.length ? um.rate.map((r, i) => (r ? (um.errors[i] ?? 0) / r : r)) : (lm?.bad ?? [])} color="var(--down)" max={1} />
                    </td>
                    <td className="right mono">{um?.mapped === false ? <span className="muted xs">not mapped</span> : `${fmtRate(um?.current)}/m`}</td>
                    <td className="spark-cell">
                      <Spark values={um?.rate ?? []} color="var(--chart-1)" />
                    </td>
                    <td className="muted">
                      <ChevronRight size={14} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {results.drawer}
      {selected && <ApiDrawer id={selected} checks={all} problems={problems.data?.items ?? []} live={L} usage={U} onClose={() => setSelected(null)} me={me} />}
    </div>
  );
}

function match(m: CheckView, q: string) {
  const s = q.trim().toLowerCase();
  return !s || [m.service, m.operation, m.cluster, m.owner, m.id, m.importance, m.scope].join(' ').toLowerCase().includes(s);
}
function sev(m: CheckView) {
  return ['critical', 'warning', 'healthy', 'off'].indexOf(health(m));
}
function sumSeries(list: (number | null)[][]): (number | null)[] {
  const n = Math.max(0, ...list.map((l) => l.length));
  return Array.from({ length: n }, (_, i) => {
    let any = false;
    let s = 0;
    for (const l of list) {
      const v = l[i];
      if (v != null) {
        any = true;
        s += v;
      }
    }
    return any ? s : null;
  });
}

function Kpi({ label, value, foot, tone, spark, onClick, help }: { help?: string; label: string; value: number; foot: string; tone?: 'ok' | 'warn' | 'down'; spark?: (number | null)[]; onClick?: () => void }) {
  const body = (
    <>
      <span className="kpi-label">
        {tone && <i />}
        {label}
      </span>
      <strong className="kpi-value">{value}</strong>
      <span className="kpi-foot">{foot}</span>
      {spark && spark.some((v) => v) ? (
        <span className="kpi-spark">
          <Spark values={spark} color={tone === 'down' ? 'var(--down)' : tone === 'ok' ? 'var(--ok)' : 'var(--chart-1)'} height={30} />
        </span>
      ) : null}
    </>
  );
  return onClick ? (
    <button type="button" className={`kpi ${tone ?? ''} ${tone && value > 0 ? 'lit' : ''}`} onClick={onClick} data-tip={help}>
      {body}
    </button>
  ) : (
    <div className={`kpi ${tone ?? ''} ${tone && value > 0 ? 'lit' : ''}`} data-tip={help}>{body}</div>
  );
}

function StatPanel({ onClick, title, value, unit, sub, values, color, tone, note, min, max, help }: { help?: string; onClick:()=>void; title: string; value: string; unit?: string; sub: string; values: (number | null)[]; color: string; tone?: 'ok' | 'warn' | 'down'; note?: string; min?: number; max?: number }) {
  const c = tone === 'down' ? 'var(--down)' : tone === 'warn' ? 'var(--warn)' : color;
  return (
    <button type="button" data-tip={help ? help : 'Select for details'} onClick={onClick} className={`panel stat-panel ${tone ?? ''}`} style={{ '--c': c } as React.CSSProperties}>
      <div className="stat-title">{title}</div>
      <div className="stat-value">
        {value}
        {unit && value !== '–' && <small>{unit}</small>}
      </div>
      <div className="stat-sub">{note ? <span className="text-warn">{note}</span> : sub}</div>
      <div className="stat-spark">
        <Spark values={values} color={c} height={54} min={min} max={max} />
      </div>
    </button>
  );
}

function TopTraffic({ checks, usage, onSelect }: { checks: CheckView[]; usage: Usage | null | undefined; onSelect: (id: string) => void }) {
  if (!usage) return <Skeleton rows={4} />;
  const rows = checks
    .map((m) => ({ m, u: usage.items[m.id] }))
    .filter((r) => r.u && r.u.mapped && (r.u.total ?? 0) > 0)
    .sort((a, b) => (b.u.total ?? 0) - (a.u.total ?? 0))
    .slice(0, 7);
  const max = Math.max(1, ...rows.map((r) => r.u.total ?? 0));
  const unmapped = checks.filter((m) => usage.items[m.id]?.mapped === false).length;
  if (!rows.length) return <div className="tchart-empty static">{usage.error ? `Traffic source unavailable: ${usage.error}` : 'No traffic recorded in this window'}</div>;
  return (
    <div className="toplist">
      {rows.map(({ m, u }) => (
        <button key={m.id} type="button" onClick={() => onSelect(m.id)}>
          <span className="toplist-name truncate">
            {m.service} <span className="muted">· {m.operation}</span>
          </span>
          <span className="toplist-val mono">
            {fmtRate(u.total)} {(u.errorRatio ?? 0) > 0.01 && <span className="text-down">· {fmtPct(u.errorRatio, 1)} err</span>}
          </span>
          <span className="toplist-bar">
            <span style={{ width: `${((u.total ?? 0) / max) * 100}%`, background: (u.errorRatio ?? 0) > 0.05 ? 'var(--down)' : m.scope === 'internal' ? 'var(--internal)' : 'var(--external)' }} />
          </span>
        </button>
      ))}
      <div className="toplist-foot xs muted">
        <span>
          <i style={{ background: 'var(--internal)' }} /> internal
        </span>
        <span>
          <i style={{ background: 'var(--external)' }} /> external
        </span>
        {unmapped > 0 && <span>{unmapped} without a traffic key</span>}
      </div>
    </div>
  );
}

/** Everything about one API on one panel: status, numbers and the real error it returned. */
function ApiDrawer({ id, checks, problems, live, usage, onClose, me }: { id: string; checks: CheckView[]; problems: Problem[]; live: Live | null | undefined; usage: Usage | null | undefined; onClose: () => void; me: Me | null }) {
  const m = checks.find((c) => c.id === id);
  const p = problems.find((x) => x.check.id === id);
  const results = usePoll<{ items: ResultRow[] }>(p ? null : `/checks/${encodeURIComponent(id)}/results?limit=30`, 0);
  const toast = useToast();
  const [running, setRunning] = useState(false);
  if (!m) return null;
  const h = health(m);
  const lm = live?.monitors[id];
  const um = usage?.items[id];
  const lastBad: ResultRow | null = p?.lastFailure ?? results.data?.items.find((r) => r.outcome !== 'ok') ?? null;
  return (
    <Drawer
      width={640}
      title={
        <span className="row" style={{ gap: 8 }}>
          <i className="dot-sm" style={{ background: HEALTH_COLOR[h] }} />
          {m.service}
        </span>
      }
      sub={`${m.operation} · ${m.cluster} · ${m.scope} · owner ${m.owner}`}
      onClose={onClose}
      foot={
        <>
          <a className="btn" href={`#/monitors/${encodeURIComponent(m.id)}`}>
            Open monitor
          </a>
          {p?.incident && (
            <a className="btn" href={`#/incidents/${p.incident.id}`}>
              Open incident
            </a>
          )}
          <span className="spacer" />
          {canOperate(me) && m.enabled && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={running}
              onClick={async () => {
                setRunning(true);
                try {
                  const r = await post<{ outcome: string }>(`/checks/${encodeURIComponent(m.id)}/run`);
                  toast(`Check finished: ${r.outcome}`);
                } catch (e) {
                  toast(errorText(e), 'error');
                } finally {
                  setRunning(false);
                }
              }}
            >
              {running ? 'Checking…' : 'Check now'}
            </button>
          )}
        </>
      }
    >
      <div className="stack">
        <div className="drawer-kpis">
          <div>
            <span>Status</span>
            <StatusBadge status={m.status} />
          </div>
          <div>
            <span>Importance</span>
            <Imp value={m.importance} />
          </div>
          <div>
            <span data-tip={HELP.p95}>Response p95</span>
            <b className="mono">{fmtMs(lm?.p95Ms)}</b>
          </div>
          <div>
            <span data-tip={HELP.failedChecks}>Failed checks</span>
            <b className="mono">{fmtPct(lm?.failRatio)}</b>
          </div>
          <div>
            <span>Traffic</span>
            <b className="mono">{um?.mapped === false ? '–' : `${fmtRate(um?.current)}/min`}</b>
          </div>
          <div>
            <span data-tip={HELP.errorRate}>Error rate</span>
            <b className="mono">{fmtPct(um?.errorRatio)}</b>
          </div>
        </div>
        <div className="drawer-chart">
          <div className="xs muted">Response time in window</div>
          <Spark values={lm?.latency ?? []} color="var(--chart-3)" height={56} />
        </div>
        {p?.incident && (
          <Alert tone="down" title={`Incident ${p.incident.id}${p.incident.acknowledgedAt ? ' · acknowledged' : ''}`}>
            Opened <Time iso={p.incident.openedAt} />
            {p.incident.notifiedGroups.length > 0 && <> · emailed {p.incident.notifiedGroups.map((g) => (g.startsWith('owner:') ? `${g.slice(6)} (owner)` : g)).join(', ')}</>}
          </Alert>
        )}
        <div>
          <h3 className="section-title">{lastBad ? (h === 'healthy' ? 'Most recent problem' : 'What the API returned') : 'Latest results'}</h3>
          {lastBad ? (
            <>
              <p className="small">
                <Time iso={lastBad.scheduledAt} /> · <strong>{lastBad.outcome}</strong>
                {lastBad.detail ? ` · ${lastBad.detail}` : ''}
              </p>
              <Evidence d={lastBad.diagnostics} />
            </>
          ) : (
            <p className="small muted">No failures in the last 30 checks.</p>
          )}
        </div>
        {m.runbook && (
          <p className="small">
            Runbook:{' '}
            <a href={m.runbook} target="_blank" rel="noreferrer noopener">
              {m.runbook}
            </a>
          </p>
        )}
      </div>
    </Drawer>
  );
}
