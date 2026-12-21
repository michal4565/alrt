import { viewerZone } from '../format';
import { useMemo, useState } from 'react';
import { Download, Printer } from 'lucide-react';
import { usePoll } from '../services/api';
import { dur, pct, localStamp } from '../format';
import type { Report, ReportMonitor } from '../types';
import { Alert, Card, DailyChart, Empty, Imp, Kpi, PageHeader, Segmented, Skeleton, go } from '../components';
import type { Me } from '../services/api';
import { DatabaseReports } from './Records';

const IMP = ['critical', 'high', 'medium', 'low', 'unassigned'];

const RANGES = [
  { id: '1', label: '24 h' },
  { id: '7', label: '7 days' },
  { id: '30', label: '30 days' },
  { id: '90', label: '90 days' },
];

function csv(rows: (string | number | null)[][]): string {
  return rows.map((r) => r.map((v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v))).join(',')).join('\n');
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

type SortKey = 'availability' | 'incidents' | 'downtimeMs' | 'p95Ms' | 'service';

export function Reports({ me }: { me: Me | null }) {
  const [days, setDays] = useState('7');
  const [scope, setScope] = useState('all');
  const [sort, setSort] = useState<SortKey>('availability');
  const from = useMemo(() => new Date(Date.now() - Number(days) * 86_400_000).toISOString(), [days]);
  const { data, error } = usePoll<Report>(`/reports?zone=${encodeURIComponent(viewerZone)}&from=${encodeURIComponent(from)}`, 0);

  const monitors = useMemo(() => {
    const list = (data?.monitors ?? []).filter((m) => scope === 'all' || m.scope === scope);
    const val = (m: ReportMonitor) => (sort === 'service' ? `${m.service} ${m.operation}` : (m[sort] ?? (sort === 'availability' ? 2 : -1)));
    return [...list].sort((a, b) => {
      const x = val(a);
      const y = val(b);
      if (typeof x === 'string' && typeof y === 'string') return x.localeCompare(y);
      return sort === 'availability' ? Number(x) - Number(y) : Number(y) - Number(x);
    });
  }, [data, scope, sort]);

  if (!data) return error ? <Alert tone="down" title="The report could not be produced">{error.message}</Alert> : <Skeleton rows={8} />;
  const t = data.totals;

  const exportMonitors = () =>
    download(
      `orion-pulse-availability-${data.environment}-${localStamp(data.from).slice(0,10)}-${localStamp(data.to).slice(0,10)}.csv`,
      csv([
        ['monitor', 'service', 'operation', 'importance', 'scope', 'cluster', 'owner', 'checks', 'failed', 'slow', 'availability_pct', 'p95_ms', 'incidents', 'downtime_min', 'mtta_min', 'mttr_min'],
        ...monitors.map((m) => [m.id, m.service, m.operation, m.importance, m.scope, m.cluster, m.owner, m.checks, m.failed, m.slow, m.availability == null ? null : (m.availability * 100).toFixed(3), m.p95Ms == null ? null : Math.round(m.p95Ms), m.incidents, Math.round(m.downtimeMs / 60000), m.mttaMs == null ? null : Math.round(m.mttaMs / 60000), m.mttrMs == null ? null : Math.round(m.mttrMs / 60000)]),
      ]),
    );
  const exportIncidents = () =>
    download(
      `orion-pulse-incidents-${data.environment}-${localStamp(data.from).slice(0,10)}-${localStamp(data.to).slice(0,10)}.csv`,
      csv([
        ['incident', 'monitor', 'service', 'operation', 'importance', 'state', 'opened_at', 'resolved_at', 'reason', 'acknowledged_by', 'resolved_by', 'fixed_by', 'root_cause'],
        ...data.incidents.map((i) => [i.id, i.checkId, i.service, i.operation, i.importance, i.state, i.openedAt, i.resolvedAt, i.reasonCode, i.acknowledgedBy, i.resolvedBy, i.fixedBy, i.rootCause]),
      ]),
    );

  return (
    <div className="stack">
      <PageHeader
        title="Reports"
        sub={`Availability, incidents and alert email activity for ${data.environment.toUpperCase()}, ${localStamp(data.from)} to ${localStamp(data.to)}`}
        actions={
          <>
            <Segmented label="Period" value={days} onChange={setDays} items={RANGES} />
            <button type="button" className="btn" onClick={() => window.print()}>
              <Printer size={15} /> Print
            </button>
          </>
        }
      />

      <div className="grid grid-kpi">
        <Kpi label="Availability" value={pct(t.availability, 3)} tone={t.availability != null && t.availability < 0.995 ? 'warn' : 'ok'} foot={`${t.checks.toLocaleString()} checks`} />
        <Kpi label="Incidents" value={t.incidents} tone={t.incidents ? 'down' : undefined} foot={`Downtime ${dur(t.downtimeMs)}`} />
        <Kpi label="Mean time to acknowledge" value={t.mttaMs == null ? '—' : dur(t.mttaMs)} foot="From opening to acknowledgement" />
        <Kpi label="Mean time to recover" value={t.mttrMs == null ? '—' : dur(t.mttrMs)} foot="From first failure to recovery" />
        <Kpi label="Alert emails" value={t.notificationsSent} tone={t.notificationsFailed ? 'warn' : undefined} foot={`${t.notificationsFailed} not delivered`} />
      </div>

      <Card title="Daily availability" desc="All monitors combined; bar colour shows whether the day met 99.9 %">
        <DailyChart from={data.from} to={data.to} days={fillDays(data)} />
      </Card>

      <div className="grid grid-2">
        <Card title="By importance" flush>
          <Breakdown rows={[...data.byImportance].sort((a, b) => IMP.indexOf(a.key) - IMP.indexOf(b.key))} imp />
        </Card>
        <Card title="By scope" flush>
          <Breakdown rows={data.byScope} />
        </Card>
      </div>

      <Card
        title="Availability by monitor"
        desc="Downtime counts from first failure to recovery; maintenance windows are excluded"
        flush
        actions={
          <>
            <Segmented label="Scope" value={scope} onChange={setScope} items={[{ id: 'all', label: 'All' }, { id: 'internal', label: 'Internal' }, { id: 'external', label: 'External' }]} />
            <select className="select" style={{ width: 170, height: 28 }} value={sort} onChange={(e) => setSort(e.target.value as SortKey)} aria-label="Sort by">
              <option value="availability">Lowest availability</option>
              <option value="incidents">Most incidents</option>
              <option value="downtimeMs">Most downtime</option>
              <option value="p95Ms">Slowest p95</option>
              <option value="service">Name</option>
            </select>
            <button type="button" className="btn btn-sm" onClick={exportMonitors}>
              <Download size={13} /> CSV
            </button>
          </>
        }
      >
        {monitors.length === 0 ? (
          <Empty title="No monitors in this period" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th data-tip="Service and operation being checked.">API</th>
                  <th data-tip="Business importance. Decides how fast alerts go out and escalate.">Importance</th>
                  <th className="hide-md" data-tip="Team responsible for this API.">Owner</th>
                  <th className="right" data-tip="Scheduled checks completed in the period.">Checks</th>
                  <th style={{ width: 200 }} data-tip="Share of completed checks that passed. 99.9% means about 1 failed check in 1,000.">Availability</th>
                  <th className="right" data-tip="95% of successful checks finished at or below this time. Failed checks are not included.">p95</th>
                  <th className="right" data-tip="Incidents opened in the period.">Incidents</th>
                  <th className="right" data-tip="Total time with an open DOWN incident in the period.">Downtime</th>
                  <th className="right hide-md" data-tip="Mean time to recovery: average time from the first failure to confirmed recovery.">MTTR</th>
                </tr>
              </thead>
              <tbody>
                {monitors.map((m) => (
                  <tr key={m.id} className="clickable" onClick={() => !m.deleted && go(`/monitors/${encodeURIComponent(m.id)}`)}>
                    <td>
                      <div className="cell-title">
                        {m.service} – {m.operation}
                        {m.deleted && <span className="badge outline" style={{ marginLeft: 6 }}>deleted</span>}
                        {!m.enabled && !m.deleted && <span className="badge" style={{ marginLeft: 6 }}>paused</span>}
                      </div>
                      <div className="cell-sub">
                        {m.cluster} · {m.scope}
                      </div>
                    </td>
                    <td>
                      <Imp value={m.importance} />
                    </td>
                    <td className="small hide-md">{m.owner}</td>
                    <td className="right num">{m.checks.toLocaleString()}</td>
                    <td>
                      <div className="row">
                        <div className="meter" style={{ flex: 1 }}>
                          <span style={{ width: `${(m.availability ?? 0) * 100}%`, background: m.availability == null ? 'var(--muted)' : m.availability >= 0.999 ? 'var(--ok)' : m.availability >= 0.99 ? 'var(--warn)' : 'var(--down)' }} />
                        </div>
                        <span className="num small" style={{ width: 62, textAlign: 'right' }}>
                          {pct(m.availability, 2)}
                        </span>
                      </div>
                    </td>
                    <td className="right num">{m.p95Ms == null ? '—' : `${Math.round(m.p95Ms)} ms`}</td>
                    <td className="right num">{m.incidents}</td>
                    <td className="right num">{m.downtimeMs ? dur(m.downtimeMs) : '—'}</td>
                    <td className="right num hide-md">{m.mttrMs == null ? '—' : dur(m.mttrMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div className="grid split" style={{ alignItems: 'start' }}>
        <Card
          title="Incident register"
          desc="Who acknowledged, who resolved, who fixed it and why it happened"
          flush
          actions={
            <button type="button" className="btn btn-sm" onClick={exportIncidents}>
              <Download size={13} /> CSV
            </button>
          }
        >
          {data.incidents.length === 0 ? (
            <Empty title="No incidents in this period" />
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th data-tip="When the incident was opened, in your device time zone.">Opened (local)</th>
                    <th data-tip="Service and operation being checked.">API</th>
                    <th data-tip="How long it took or lasted.">Duration</th>
                    <th data-tip="When someone took ownership, and who.">Acknowledged</th>
                    <th data-tip="Resolved means Pulse confirmed recovery automatically; closed means a person ended it.">Resolved / closed</th>
                    <th data-tip="Who fixed the problem, from the post-incident review.">Fixed by</th>
                    <th data-tip="Cause recorded in the post-incident review.">Root cause</th>
                  </tr>
                </thead>
                <tbody>
                  {data.incidents.map((i) => (
                    <tr key={i.id} className="clickable" onClick={() => go(`/incidents/${i.id}`)}>
                      <td className="nowrap small">{localStamp(i.openedAt)}</td>
                      <td>
                        <div className="cell-title">
                          {i.service} – {i.operation}
                        </div>
                        <div className="cell-sub">
                          <Imp value={i.importance} /> · {i.reasonCode ?? i.kind}
                        </div>
                      </td>
                      <td className="num nowrap">{i.resolvedAt ? dur(Date.parse(i.resolvedAt) - Date.parse(i.openedAt)) : 'ongoing'}</td>
                      <td className="small">{i.acknowledgedBy ?? '—'}</td>
                      <td className="small">{i.resolvedBy === 'pulse' ? 'Automatically' : (i.resolvedBy ?? '—')}</td>
                      <td className="small">{i.fixedBy ?? '—'}</td>
                      <td className="small" style={{ maxWidth: 260 }}>
                        {i.rootCause ?? <span className="muted">Not reviewed</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
        <Card title="Emails by recipient" desc="Alert emails sent per contact point or owner team" flush>
          {data.notificationsByContact.length === 0 ? (
            <Empty title="No alert emails" />
          ) : (
            <ul className="list">
              {[...data.notificationsByContact]
                .sort((a, b) => b.sent - a.sent)
                .map((c) => (
                  <li key={c.target}>
                    <span className="truncate" style={{ flex: 1 }}>
                      {c.target.startsWith('owner:') ? (
                        <>
                          {c.target.slice(6)} <span className="muted small">(owner)</span>
                        </>
                      ) : (
                        c.target
                      )}
                    </span>
                    <span className="num strong">{c.sent}</span>
                    {c.failed > 0 && <span className="badge down">{c.failed} failed</span>}
                  </li>
                ))}
            </ul>
          )}
        </Card>
      </div>

      <DatabaseReports me={me} />
    </div>
  );
}

function Breakdown({ rows, imp }: { rows: Report['byImportance']; imp?: boolean }) {
  if (!rows.length) return <Empty title="No data" />;
  return (
    <table className="table">
      <thead>
        <tr>
          <th>{imp ? 'Importance' : 'Scope'}</th>
          <th className="right" data-tip="Share of completed checks that passed. 99.9% means about 1 failed check in 1,000.">Availability</th>
          <th className="right" data-tip="Incidents opened in the period.">Incidents</th>
          <th className="right" data-tip="Total time with an open DOWN incident in the period.">Downtime</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.key}>
            <td>{imp ? <Imp value={r.key} /> : <span style={{ textTransform: 'capitalize' }}>{r.key}</span>}</td>
            <td className="right num">{pct(r.availability, 3)}</td>
            <td className="right num">{r.incidents}</td>
            <td className="right num">{r.downtimeMs ? dur(r.downtimeMs) : '—'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** One entry per calendar day (local) in the period, so quiet days still show. */
function fillDays(r: Report) {
  const byDay = new Map(r.daily.map((d) => [d.day, d]));
  const out: Report['daily'] = [];
  const end = Date.parse(localStamp(Date.parse(r.to)-1).slice(0,10));
  for (let t = Date.parse(localStamp(r.from).slice(0,10)); t <= end; t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    out.push(byDay.get(day) ?? { day, availability: null, incidents: 0 });
  }
  return out.length > 92 ? r.daily : out;
}
