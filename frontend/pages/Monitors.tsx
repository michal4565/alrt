import { useMemo, useState } from 'react';
import { Copy, Download, MoreHorizontal, Pause, Pencil, Play, Plus, Search, Timer, Trash2, Zap } from 'lucide-react';
import { api, canOperate, del, errorText, post, usePoll, type Me } from '../services/api';
import { dur, interval as fmtInterval, pct, localStamp } from '../format';
import type { CheckView, HistoryItem, Incident, Result, Uptime, WindowStats } from '../types';
import {
  Alert,
  Card,
  Empty,
  Field,
  Imp,
  Kpi,
  LatencyChart,
  Modal,
  PageHeader,
  ReasonDialog,
  Segmented,
  Skeleton,
  StatusBadge,
  StatusDot,
  Switch,
  Tabs,
  Time,
  UptimeBar,
  UptimeLegend,
  go,
  incidentStatus,
  useOutsideClose,
  useToast,
} from '../components';

const INTERVALS = ['15s', '30s', '1m', '2m', '5m', '10m', '15m', '30m', '1h'];

/** Pause/resume with a mandatory reason when pausing. */
export function useMonitorActions(reload: () => void) {
  const toast = useToast();
  const [pausing, setPausing] = useState<CheckView | null>(null);
  const [timing, setTiming] = useState<CheckView | null>(null);
  const toggle = async (c: CheckView, enabled: boolean) => {
    if (!enabled) return setPausing(c);
    try {
      await post(`/monitors/${encodeURIComponent(c.id)}/enabled`, { enabled: true });
      toast(`Monitoring resumed for ${c.service} – ${c.operation}`);
      reload();
    } catch (e) {
      toast(errorText(e), 'error');
    }
  };
  const dialogs = (
    <>
      {pausing && (
        <ReasonDialog
          title={`Pause ${pausing.service} – ${pausing.operation}`}
          label="Why is monitoring being paused?"
          confirm="Pause monitoring"
          danger
          onClose={() => setPausing(null)}
          onSubmit={async (reason) => {
            await post(`/monitors/${encodeURIComponent(pausing.id)}/enabled`, { enabled: false, reason });
            toast('Monitoring paused');
            reload();
          }}
        >
          <Alert tone="warn">No checks run and no alerts are sent while paused. {pausing.openIncidentId ? 'The open incident will be closed and the people already notified will be told.' : ''}</Alert>
        </ReasonDialog>
      )}
      {timing && <IntervalDialog check={timing} onClose={() => setTiming(null)} onDone={reload} />}
    </>
  );
  return { toggle, setTiming, dialogs };
}

function IntervalDialog({ check, onClose, onDone }: { check: CheckView; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [value, setValue] = useState<string>(fmtInterval(check.intervalMs));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const save = async (v: string | null) => {
    setBusy(true);
    setErr(null);
    try {
      await post(`/monitors/${encodeURIComponent(check.id)}/interval`, { interval: v });
      toast(v ? `Checks now run every ${v}` : 'Interval reset to the importance default');
      onDone();
      onClose();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Change check interval"
      onClose={onClose}
      foot={
        <>
          <button type="button" className="btn" disabled={busy} onClick={() => void save(null)}>
            Use importance default
          </button>
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={busy || !/^\d+(s|m|h)$/.test(value)} onClick={() => void save(value)}>
            Save interval
          </button>
        </>
      }
    >
      <div className="stack">
        <p className="small muted">
          {check.service} – {check.operation} currently runs every <strong>{fmtInterval(check.intervalMs)}</strong>. Importance <Imp value={check.importance} /> defaults to {fmtInterval(check.policy.intervalMs)}.
        </p>
        <div className="row-wrap">
          {INTERVALS.map((i) => (
            <button key={i} type="button" className={`btn btn-sm ${value === i ? 'btn-primary' : ''}`} onClick={() => setValue(i)}>
              {i}
            </button>
          ))}
        </div>
        <Field label="Custom interval" hint="For example 45s, 20m or 2h. Must be longer than the request timeout." error={err}>
          {(id) => <input id={id} className="input" value={value} onChange={(e) => setValue(e.target.value.trim())} />}
        </Field>
      </div>
    </Modal>
  );
}

export function MonitorList({ me }: { me: Me | null }) {
  const { data, error, reload } = usePoll<{ items: CheckView[] }>('/checks', 15_000);
  const uptime = usePoll<Uptime>('/uptime?hours=24&buckets=48', 60_000).data;
  const [scope, setScope] = useState<'all' | 'internal' | 'external'>('all');
  const [imp, setImp] = useState('all');
  const [state, setState] = useState('all');
  const [q, setQ] = useState('');
  const actions = useMonitorActions(reload);
  const items = data?.items ?? [];

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return items
      .filter((c) => scope === 'all' || c.scope === scope)
      .filter((c) => imp === 'all' || c.importance === imp)
      .filter((c) => state === 'all' || (state === 'failing' ? ['down', 'pending', 'degraded', 'config_error'].includes(c.status) : state === 'paused' ? !c.enabled : state === 'up' ? c.status === 'healthy' : true))
      .filter((c) => !needle || [c.id, c.service, c.operation, c.cluster, c.owner, c.target, ...c.tags].join(' ').toLowerCase().includes(needle))
      .sort((a, b) => a.service.localeCompare(b.service) || a.operation.localeCompare(b.operation) || a.cluster.localeCompare(b.cluster));
  }, [items, scope, imp, state, q]);

  if (!data) return error ? <Alert tone="down" title="Monitors could not be loaded">{error.message}</Alert> : <Skeleton rows={8} />;
  const count = (s: string) => items.filter((c) => s === 'all' || c.scope === s).length;

  return (
    <div>
      <PageHeader
        title="Monitors"
        sub="Every API Orion depends on, internal and external, with how often it is checked and who is told when it fails."
        actions={
          canOperate(me) && (
            <a className="btn btn-primary" href="#/monitors/new">
              <Plus size={16} /> New monitor
            </a>
          )
        }
      />
      <Tabs
        value={scope}
        onChange={setScope}
        items={[
          { id: 'all', label: 'All APIs', count: count('all') },
          { id: 'internal', label: 'Internal', count: count('internal') },
          { id: 'external', label: 'External', count: count('external') },
        ]}
      />
      <div className="row-wrap" style={{ marginBottom: 14 }}>
        <div className="search" style={{ width: 300 }}>
          <Search size={15} />
          <input className="input" placeholder="Search service, cluster, owner, tag…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search monitors" />
        </div>
        <Segmented
          label="Importance"
          value={imp}
          onChange={setImp}
          items={[{ id: 'all', label: 'All' }, ...['critical', 'high', 'medium', 'low'].map((i) => ({ id: i, label: <span className={`imp ${i}`}>{i}</span> }))]}
        />
        <select className="select" style={{ width: 160 }} value={state} onChange={(e) => setState(e.target.value)} aria-label="Status filter">
          <option value="all">Any status</option>
          <option value="failing">Failing or slow</option>
          <option value="up">Up</option>
          <option value="paused">Paused</option>
        </select>
        <span className="spacer" />
        <span className="small muted">
          {filtered.length} of {items.length}
        </span>
      </div>
      <div className="card">
        {filtered.length === 0 ? (
          <Empty icon={<Search size={20} />} title="No monitors match">
            Change the filters{canOperate(me) ? ', or add a new monitor' : ''}.
          </Empty>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: 28 }} />
                  <th data-tip="Service and operation being checked.">API</th>
                  <th data-tip="Business importance. Decides how fast alerts go out and escalate.">Importance</th>
                  <th data-tip="How often Pulse runs this check.">Every</th>
                  <th className="hide-md" style={{ minWidth: 110, width: '20%' }} data-tip="Results over the last 24 hours, oldest on the left. Hover a block for its time and result.">Last 24 hours</th>
                  <th data-tip="When the most recent scheduled check ran, in your time zone. Hover for the exact time.">Last check</th>
                  <th className="right" data-tip="Switch off to pause checks and alerts for this monitor.">Active</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((c) => (
                  <tr key={c.id} className="clickable" onClick={() => go(`/monitors/${encodeURIComponent(c.id)}`)}>
                    <td>
                      <StatusDot status={c.status} />
                    </td>
                    <td style={{ maxWidth: 380 }} title={`${c.method} ${c.target}`}>
                      <div className="cell-title truncate">
                        {c.service} – {c.operation}
                      </div>
                      <div className="cell-sub truncate">
                        <span className={`badge ${c.scope === 'external' ? 'info' : 'outline'}`} style={{ height: 18, fontSize: 10.5, marginRight: 6 }}>
                          {c.scope}
                        </span>
                        {c.cluster} · {c.owner}
                      </div>
                    </td>
                    <td className="nowrap">
                      <Imp value={c.importance} />
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      {canOperate(me) ? (
                        <button type="button" className="btn btn-ghost btn-sm" title="Change interval" onClick={() => actions.setTiming(c)}>
                          <Timer size={13} /> {fmtInterval(c.intervalMs)}
                        </button>
                      ) : (
                        <span className="small">{fmtInterval(c.intervalMs)}</span>
                      )}
                    </td>
                    <td className="hide-md">{uptime ? <UptimeBar check={c.id} buckets={uptime.buckets[c.id]} bucketMs={uptime.bucketMs} to={uptime.to} compact /> : null}</td>
                    <td className="small">
                      <Time iso={c.lastResultAt} />
                      {c.status !== 'healthy' && c.enabled && (
                        <div>
                          <StatusBadge status={c.status} />
                        </div>
                      )}
                    </td>
                    <td className="right" onClick={(e) => e.stopPropagation()}>
                      <Switch checked={c.enabled} label={c.enabled ? 'Pause monitoring' : 'Resume monitoring'} disabled={!canOperate(me)} onChange={(v) => void actions.toggle(c, v)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {actions.dialogs}
    </div>
  );
}

// ------------------------------------------------------------------ detail

interface Detail {
  check: CheckView;
  windows: Record<'1h' | '24h' | '7d' | '30d', WindowStats>;
  latencySeries: { t: string; ms: number; outcome: string }[];
  incidents: Incident[];
}

const OUTCOME: Record<string, string> = { ok: 'ok', slow: 'warn', fail: 'down', error: '' };

function ActionsMenu({ me, check, onDelete }: { me: Me | null; check: CheckView; onDelete: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useOutsideClose(open, () => setOpen(false));
  if (!canOperate(me)) return null;
  return (
    <div style={{ position: 'relative' }} ref={ref}>
      <button type="button" className="btn btn-icon" aria-label="More actions" aria-expanded={open} onClick={() => setOpen((x) => !x)}>
        <MoreHorizontal size={16} />
      </button>
      {open && (
        <div className="menu" role="menu">
          <button type="button" role="menuitem" onClick={() => go(`/monitors/clone/${encodeURIComponent(check.id)}`)}>
            <Copy size={14} /> Duplicate
          </button>
          <button type="button" role="menuitem" onClick={() => window.open(`/api/v1/export/results.csv?checkId=${encodeURIComponent(check.id)}`, '_blank', 'noopener')}>
            <Download size={14} /> Export results (CSV)
          </button>
          <button type="button" role="menuitem" className="danger" onClick={onDelete}>
            <Trash2 size={14} /> Delete monitor
          </button>
        </div>
      )}
    </div>
  );
}

export function MonitorDetail({ id, me }: { id: string; me: Me | null }) {
  const { data, error, reload } = usePoll<Detail>(`/checks/${encodeURIComponent(id)}`, 15_000);
  const uptime = usePoll<Uptime>('/uptime?hours=168&buckets=84', 120_000).data;
  const [tab, setTab] = useState<'results' | 'incidents' | 'alerting' | 'definition' | 'history'>('results');
  const [deleting, setDeleting] = useState(false);
  const [running, setRunning] = useState(false);
  const toast = useToast();
  const actions = useMonitorActions(reload);

  if (!data) return error ? <Alert tone="down" title="Monitor not found">{error.status === 404 ? 'It may have been deleted.' : error.message} <a href="#/monitors">Back to monitors</a></Alert> : <Skeleton rows={8} />;
  const c = data.check;
  const w = data.windows;

  const runNow = async () => {
    setRunning(true);
    try {
      const r = await post<{ outcome: string; reasonCode: string; durationMs: number; detail: string | null }>(`/checks/${encodeURIComponent(c.id)}/run`);
      toast(`Check ${r.outcome === 'ok' ? 'passed' : r.outcome}: ${r.reasonCode} in ${r.durationMs} ms${r.detail ? ` – ${r.detail}` : ''}`, r.outcome === 'ok' || r.outcome === 'slow' ? 'ok' : 'error');
      reload();
    } catch (e) {
      toast(errorText(e), 'error');
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="stack">
      <PageHeader
        title={
          <span className="row" style={{ gap: 10 }}>
            {c.service} – {c.operation}
            <StatusBadge status={c.status} />
          </span>
        }
        sub={
          <span className="row-wrap" style={{ gap: 10 }}>
            <Imp value={c.importance} />
            <span className={`badge ${c.scope === 'external' ? 'info' : 'outline'}`}>{c.scope}</span>
            <span>{c.cluster}</span>
            <span className="mono">
              {c.method} {c.target}
            </span>
          </span>
        }
        actions={
          <>
            {canOperate(me) && (
              <>
                <button type="button" className="btn" disabled={running || !!c.configError} onClick={() => void runNow()}>
                  <Zap size={15} /> {running ? 'Running…' : 'Run check now'}
                </button>
                <button type="button" className="btn" onClick={() => actions.setTiming(c)}>
                  <Timer size={15} /> Every {fmtInterval(c.intervalMs)}
                </button>
                <button type="button" className="btn" onClick={() => void actions.toggle(c, !c.enabled)}>
                  {c.enabled ? (
                    <>
                      <Pause size={15} /> Pause
                    </>
                  ) : (
                    <>
                      <Play size={15} /> Resume
                    </>
                  )}
                </button>
              </>
            )}
            {canOperate(me) && (
              <a className="btn btn-primary" href={`#/monitors/${encodeURIComponent(c.id)}/edit`}>
                <Pencil size={15} /> Edit
              </a>
            )}
            <ActionsMenu me={me} check={c} onDelete={() => setDeleting(true)} />
          </>
        }
      />

      {!c.enabled && <Alert tone="warn" title="Monitoring is paused">{c.disabledReason ?? 'No reason recorded.'}</Alert>}
      {c.configError && <Alert tone="down" title="This monitor cannot run">{c.configError}</Alert>}
      {c.openIncidentId && (
        <Alert tone="down" title="Incident in progress">
          <a href={`#/incidents/${c.openIncidentId}`}>Open the incident</a> {c.openIncidentAcknowledged ? '(acknowledged)' : '(not yet acknowledged)'}
        </Alert>
      )}

      <div className="grid grid-kpi">
        <Kpi label="Availability 24 h" value={pct(w['24h'].availability)} tone={w['24h'].availability != null && w['24h'].availability < 0.99 ? 'down' : undefined} foot={`${w['24h'].completed} checks · ${w['24h'].failed} failed`} />
        <Kpi label="Availability 7 days" value={pct(w['7d'].availability)} foot={`30 days: ${pct(w['30d'].availability)}`} />
        <Kpi label="p95 response 24 h" value={w['24h'].p95Ms != null ? `${Math.round(w['24h'].p95Ms)} ms` : '—'} tone={w['24h'].p95Ms != null && w['24h'].p95Ms > c.latencyBudgetMs ? 'warn' : undefined} foot={`Budget ${c.latencyBudgetMs} ms · avg ${w['24h'].avgMs != null ? Math.round(w['24h'].avgMs) : '—'} ms`} />
        <Kpi label="Last check" value={<Time iso={c.lastResultAt} />} foot={c.lastOutcome ? `${c.lastOutcome} · ${c.lastReason}` : 'No result yet'} />
        <Kpi label="Next check" value={c.enabled ? <Time iso={c.nextDueAt} /> : 'Paused'} foot={`Every ${fmtInterval(c.intervalMs)} · timeout ${c.timeoutMs} ms`} />
      </div>

      <Card title="Last 7 days" desc="Each bar is 2 hours" actions={<UptimeLegend />}>
        {uptime ? <UptimeBar check={c.id} buckets={uptime.buckets[c.id]} bucketMs={uptime.bucketMs} to={uptime.to} /> : <div className="skeleton" style={{ height: 24 }} />}
      </Card>

      <Card title="Response time" desc="Scheduled checks in the last 24 hours. Red points are failures.">
        <LatencyChart check={c.id} points={data.latencySeries} budgetMs={c.latencyBudgetMs} />
      </Card>

      <div>
        <Tabs
          value={tab}
          onChange={setTab}
          items={[
            { id: 'results', label: 'Recent checks' },
            { id: 'incidents', label: 'Incidents', count: data.incidents.length },
            { id: 'alerting', label: 'Who is alerted' },
            { id: 'definition', label: 'Definition' },
            { id: 'history', label: 'Change history' },
          ]}
        />
        {tab === 'results' && <Results id={c.id} />}
        {tab === 'incidents' && <IncidentTable items={data.incidents} />}
        {tab === 'alerting' && <AlertingFacts c={c} />}
        {tab === 'definition' && <DefinitionFacts c={c} />}
        {tab === 'history' && <MonitorHistory id={c.id} />}
      </div>

      {actions.dialogs}
      {deleting && (
        <ReasonDialog
          title={`Delete ${c.service} – ${c.operation}?`}
          label="Why is this monitor being deleted?"
          confirm="Delete monitor"
          danger
          onClose={() => setDeleting(false)}
          onSubmit={async (reason) => {
            await del(`/config/monitor/${encodeURIComponent(c.id)}?note=${encodeURIComponent(reason)}`);
            toast('Monitor deleted. Its results and incidents are kept for reports.');
            go('/monitors');
          }}
        >
          <Alert tone="warn">Checks stop immediately and any open incident is closed. History stays available in reports. The id “{c.id}” cannot be reused.</Alert>
        </ReasonDialog>
      )}
    </div>
  );
}

function Results({ id }: { id: string }) {
  const { data } = usePoll<{ items: Result[] }>(`/checks/${encodeURIComponent(id)}/results?limit=50`, 15_000);
  if (!data) return <Skeleton />;
  if (!data.items.length) return <Empty title="No results yet" />;
  return (
    <div className="card">
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th data-tip="When the check was due to run, in your device time zone.">Scheduled (local)</th>
              <th data-tip="ok passed; slow passed but over the response-time budget; fail got a wrong answer; error could not be verified (timeout, DNS, TLS, refused connection).">Outcome</th>
              <th data-tip="Why the check did not pass, as a short code. Hover or open the row for the full error the API returned.">Reason</th>
              <th className="right" data-tip="HTTP status code the API returned. Empty when no response was received.">HTTP</th>
              <th className="right" data-tip="How long it took or lasted.">Duration</th>
              <th data-tip="What Pulse expected and what it observed.">Detail</th>
            </tr>
          </thead>
          <tbody>
            {data.items.map((r) => (
              <tr key={r.id}>
                <td className="mono nowrap">{localStamp(r.scheduledAt)}</td>
                <td>
                  <span className={`badge ${OUTCOME[r.outcome] ?? ''}`}>{r.inMaintenance ? 'maintenance' : r.outcome}</span>
                </td>
                <td className="mono">{r.reasonCode}</td>
                <td className="right num">{r.httpStatus ?? '—'}</td>
                <td className="right num">{r.durationMs} ms</td>
                <td className="small muted" style={{ maxWidth: 420 }}>
                  <div className="truncate" title={r.detail ?? ''}>
                    {r.detail ?? ''}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function IncidentTable({ items }: { items: Incident[] }) {
  if (!items.length) return <Empty title="No incidents recorded" />;
  return (
    <div className="card">
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th data-tip="Current state. Hover a badge for its meaning.">Status</th>
              <th data-tip="When the incident was opened, in your time zone.">Opened</th>
              <th data-tip="How long it took or lasted.">Duration</th>
              <th data-tip="Why the check did not pass, as a short code. Hover or open the row for the full error the API returned.">Reason</th>
              <th data-tip="Pulse when recovery was confirmed automatically, otherwise the person who closed it.">Resolved by</th>
              <th data-tip="Cause recorded in the post-incident review.">Root cause</th>
            </tr>
          </thead>
          <tbody>
            {items.map((i) => (
              <tr key={i.id} className="clickable" onClick={() => go(`/incidents/${i.id}`)}>
                <td>
                  <StatusBadge status={incidentStatus(i)} />
                </td>
                <td className="nowrap">{localStamp(i.openedAt)}</td>
                <td className="num">{dur((i.resolvedAt ? Date.parse(i.resolvedAt) : Date.now()) - Date.parse(i.firstFailureAt))}</td>
                <td className="mono">{i.reasonCode ?? i.kind}</td>
                <td>{i.resolvedBy ?? '—'}</td>
                <td className="small truncate" style={{ maxWidth: 280 }}>
                  {i.rootCause ?? <span className="muted">Not reviewed</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const label = (t: string) => (t.startsWith('owner:') ? `${t.slice(6)} (owner)` : t);

function AlertingFacts({ c }: { c: CheckView }) {
  const p = c.policy;
  return (
    <div className="grid grid-2">
      <Card title="Recipients" desc="Worked out from the contact point, owner and routing rules">
        <dl className="facts">
          <dt>Notified when it opens</dt>
          <dd>{c.notify.length ? <div className="row-wrap">{c.notify.map((t) => <span className="chip" key={t}>{label(t)}</span>)}</div> : <span className="muted">Nobody – add a contact point or a routing rule</span>}</dd>
          <dt>Escalated to</dt>
          <dd>{c.escalateTo.length ? <div className="row-wrap">{c.escalateTo.map((t) => <span className="chip" key={t}>{label(t)}</span>)}</div> : <span className="muted">No escalation</span>}</dd>
          <dt>Contact point</dt>
          <dd>{c.notifyGroup ?? '—'}</dd>
          <dt>Owner notified</dt>
          <dd>{c.notifyOwner ? `Yes (${c.owner})` : 'No'}</dd>
          <dt>Routing rules applied</dt>
          <dd>{c.routingRules.length ? c.routingRules.join(', ') : 'None'}</dd>
        </dl>
        <div style={{ marginTop: 12 }}>
          <a href="#/alerting/routing" className="small">
            Manage routing rules →
          </a>
        </div>
      </Card>
      <Card title="Alert policy" desc={`From the ${c.importance} importance policy, with any overrides on this monitor`}>
        <dl className="facts">
          <dt>Check every</dt>
          <dd>{fmtInterval(c.intervalMs)}</dd>
          <dt>Open an incident after</dt>
          <dd>{p.failuresToOpen} consecutive failures</dd>
          <dt>Mark degraded after</dt>
          <dd>{p.slowToDegrade} slow responses</dd>
          <dt>Resolve after</dt>
          <dd>{p.successesToResolve} consecutive successes</dd>
          <dt>Reminder emails</dt>
          <dd>{p.digestOnly ? 'Daily digest only' : p.repeatMs ? `Every ${dur(p.repeatMs)} until acknowledged` : 'None'}</dd>
          <dt>Escalate after</dt>
          <dd>{p.escalateAfterMs ? dur(p.escalateAfterMs) : 'Never'}</dd>
        </dl>
        <div style={{ marginTop: 12 }}>
          <a href="#/alerting/policies" className="small">
            Manage policies →
          </a>
        </div>
      </Card>
    </div>
  );
}

function DefinitionFacts({ c }: { c: CheckView }) {
  return (
    <Card title="Definition">
      <dl className="facts">
        <dt>Monitor id</dt>
        <dd className="mono">{c.id}</dd>
        {c.description && (
          <>
            <dt>Description</dt>
            <dd>{c.description}</dd>
          </>
        )}
        <dt>Request</dt>
        <dd className="mono">
          {c.requestType.toUpperCase()} {c.method} {c.target}
        </dd>
        <dt>URL source</dt>
        <dd className="mono">{c.urlSource}</dd>
        <dt>Authentication</dt>
        <dd>{c.authProfile ?? 'None'}</dd>
        <dt>Expected</dt>
        <dd>{c.expected}</dd>
        <dt>Verifies</dt>
        <dd>{c.verifies}</dd>
        <dt>Timeout / latency budget</dt>
        <dd>
          {c.timeoutMs} ms / {c.latencyBudgetMs} ms
        </dd>
        <dt>Owner</dt>
        <dd>{c.owner}</dd>
        <dt>Used by</dt>
        <dd>{c.consumers.join(', ')}</dd>
        <dt>Tags</dt>
        <dd>{c.tags.length ? c.tags.join(', ') : '—'}</dd>
        {c.configKey && (
          <>
            <dt>Orion configuration key</dt>
            <dd className="mono">{c.configKey}</dd>
          </>
        )}
        {c.runbook && (
          <>
            <dt>Runbook</dt>
            <dd>
              <a href={c.runbook} target="_blank" rel="noopener noreferrer">
                {c.runbook}
              </a>
            </dd>
          </>
        )}
      </dl>
    </Card>
  );
}

export function MonitorHistory({ id }: { id: string }) {
  const { data } = usePoll<{ items: HistoryItem[] }>(`/config/history?kind=monitor&id=${encodeURIComponent(id)}`, 0);
  if (!data) return <Skeleton />;
  return <HistoryTable items={data.items} />;
}

export function HistoryTable({ items, showEntity }: { items: HistoryItem[]; showEntity?: boolean }) {
  const [open, setOpen] = useState<HistoryItem | null>(null);
  if (!items.length) return <Empty title="No changes recorded" />;
  return (
    <div className="card">
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th data-tip="When the change was made, in your device time zone.">When (local)</th>
              <th data-tip="The signed-in user or system that made the change.">Who</th>
              {showEntity && <th data-tip="The item that was changed.">What</th>}
              <th data-tip="What kind of change was made.">Change</th>
              <th data-tip="Configuration version after this change. Every saved change gets a new version.">Version</th>
              <th data-tip="Comment entered with the change.">Note</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {items.map((h) => (
              <tr key={h.id}>
                <td className="nowrap">{localStamp(h.at)}</td>
                <td>{h.actor}</td>
                {showEntity && (
                  <td>
                    <span className="badge outline">{h.kind}</span> <span className="mono">{h.entityId}</span>
                  </td>
                )}
                <td>
                  <span className={`badge ${h.action === 'delete' ? 'down' : h.action === 'create' ? 'ok' : 'info'}`}>{h.action}</span>
                </td>
                <td className="num">v{h.version}</td>
                <td className="small">{h.note ?? '—'}</td>
                <td className="right">
                  {h.body != null && (
                    <button type="button" className="link-btn small" onClick={() => setOpen(h)}>
                      View
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {open && (
        <Modal title={`${open.kind} ${open.entityId} · v${open.version}`} onClose={() => setOpen(null)}>
          <pre className="mail">{JSON.stringify(open.body, null, 2)}</pre>
        </Modal>
      )}
    </div>
  );
}

/** Used by the editor to load a monitor's stored definition. */
export const loadDefinition = (id: string) => api<{ entity: { version: number; body: Record<string, unknown> } }>(`/monitors/${encodeURIComponent(id)}/definition`);
