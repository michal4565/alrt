import { Evidence } from '../components/Evidence';
import type { ProblemResult } from '../types';
import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, BellRing, Check, CheckCircle2, CircleSlash, Download, Mail, MessageSquare, OctagonAlert, RefreshCw, Search, ShieldCheck, TrendingUp, UserCheck } from 'lucide-react';
import { canOperate, errorText, post, put, usePoll, type Me } from '../services/api';
import { dur, localStamp } from '../format';
import type { Attempt, CheckView, Incident, IncidentEvent, Job } from '../types';
import { Alert, Card, Empty, Field, Imp, Modal, PageHeader, ReasonDialog, Segmented, Skeleton, StatusBadge, Tabs, Time, go, incidentStatus, useToast } from '../components';

type StateFilter = 'active' | 'resolved' | 'closed' | 'all';

export function IncidentList() {
  const [state, setState] = useState<StateFilter>('active');
  const [imp, setImp] = useState('all');
  const [q, setQ] = useState('');
  const path = `/incidents?limit=200${state === 'active' ? '&state=open' : state === 'all' ? '' : `&state=${state}`}${imp !== 'all' ? `&importance=${imp}` : ''}`;
  const { data, error } = usePoll<{ items: Incident[] }>(path, 15_000);
  const items = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (data?.items ?? []).filter((i) => !needle || [i.service, i.operation, i.cluster, i.reasonCode, i.detail, i.rootCause, i.resolvedBy, i.fixedBy, i.owner].join(' ').toLowerCase().includes(needle));
  }, [data, q]);

  return (
    <div>
      <PageHeader
        title="Incidents"
        sub="Every outage and slowdown, who was emailed, who acted and what fixed it."
        actions={
          <a className="btn" href="/api/v1/export/incidents.csv" target="_blank" rel="noopener">
            <Download size={15} /> Export CSV
          </a>
        }
      />
      <Tabs
        value={state}
        onChange={setState}
        items={[
          { id: 'active', label: 'Active' },
          { id: 'resolved', label: 'Resolved' },
          { id: 'closed', label: 'Closed manually' },
          { id: 'all', label: 'All' },
        ]}
      />
      <div className="row-wrap" style={{ marginBottom: 14 }}>
        <div className="search" style={{ width: 300 }}>
          <Search size={15} />
          <input className="input" placeholder="Search service, reason, root cause…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search incidents" />
        </div>
        <Segmented label="Importance" value={imp} onChange={setImp} items={[{ id: 'all', label: 'All' }, ...['critical', 'high', 'medium', 'low'].map((i) => ({ id: i, label: <span className={`imp ${i}`}>{i}</span> }))]} />
      </div>
      <div className="card">
        {!data ? (
          error ? (
            <Alert tone="down">{error.message}</Alert>
          ) : (
            <div style={{ padding: 18 }}>
              <Skeleton rows={6} />
            </div>
          )
        ) : items.length === 0 ? (
          <Empty icon={<CheckCircle2 size={20} />} title={state === 'active' ? 'No active incidents' : 'No incidents match'} />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th data-tip="Current state. Hover a badge for its meaning.">Status</th>
                  <th data-tip="Service and operation being checked.">API</th>
                  <th data-tip="Business importance. Decides how fast alerts go out and escalate.">Importance</th>
                  <th data-tip="When the incident was opened, in your device time zone.">Opened (local)</th>
                  <th data-tip="How long it took or lasted.">Duration</th>
                  <th data-tip="Extra probe attempts within this scheduled check">Retries</th>
                    <th data-tip="Why the check did not pass, as a short code. Hover or open the row for the full error the API returned.">Reason</th>
                  <th data-tip="Who took ownership. Acknowledging stops reminders and escalation; monitoring continues.">Acknowledged by</th>
                  <th data-tip="Pulse when recovery was confirmed automatically, otherwise the person who closed it.">Resolved / closed by</th>
                </tr>
              </thead>
              <tbody>
                {items.map((i) => (
                  <tr key={i.id} className="clickable" onClick={() => go(`/incidents/${i.id}`)}>
                    <td>
                      <StatusBadge status={incidentStatus(i)} />
                    </td>
                    <td>
                      <div className="cell-title">
                        {i.service} – {i.operation}
                      </div>
                      <div className="cell-sub">
                        {i.cluster}
                        {i.kind === 'degraded' ? ' · slow responses' : ''}
                      </div>
                    </td>
                    <td>
                      <Imp value={i.importance} />
                    </td>
                    <td className="nowrap">{localStamp(i.openedAt)}</td>
                    <td className="num nowrap">{dur((i.resolvedAt ? Date.parse(i.resolvedAt) : Date.now()) - Date.parse(i.firstFailureAt))}</td>
                    <td className="mono small">{i.reasonCode ?? '—'}</td>
                    <td className="small">{i.acknowledgedBy ?? <span className="muted">—</span>}</td>
                    <td className="small">
                      {i.resolvedBy ? (i.resolvedBy === 'pulse' ? 'Recovered automatically' : i.resolvedBy) : <span className="muted">—</span>}
                      {i.fixedBy && <div className="cell-sub">Fixed by {i.fixedBy}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ detail

interface IncidentDetailData {
  facts: {checks:number; retries:number; partial:boolean; status:number|null; correlation:string|null; suggestion:string; reportedAt:string|null};
  evidence: {first:ProblemResult|null; latest:ProblemResult|null};
  incident: Incident;
  check: CheckView | null;
  events: IncidentEvent[];
  notifications: Job[];
  deliveryAttempts: Attempt[];
  results: { attempts:number; scheduledAt: string; durationMs: number; outcome: string; httpStatus: number | null; reasonCode: string; detail: string | null }[];
}

const EVENT: Record<string, { label: string; tone: string; icon: typeof Check }> = {
  opened: { label: 'Incident opened', tone: 'down', icon: OctagonAlert },
  degraded: { label: 'Degraded', tone: 'warn', icon: TrendingUp },
  acknowledged: { label: 'Acknowledged', tone: 'info', icon: UserCheck },
  note: { label: 'Note', tone: '', icon: MessageSquare },
  reminder: { label: 'Reminder sent', tone: '', icon: BellRing },
  escalated: { label: 'Escalated', tone: 'warn', icon: ArrowUpRight },
  resolved: { label: 'Resolved', tone: 'ok', icon: CheckCircle2 },
  closed: { label: 'Closed', tone: '', icon: CircleSlash },
  review_updated: { label: 'Review updated', tone: 'info', icon: ShieldCheck },
  notify_open: { label: 'Alert email queued', tone: '', icon: Mail },
  notify_reminder: { label: 'Reminder email queued', tone: '', icon: Mail },
  notify_escalation: { label: 'Escalation email queued', tone: 'warn', icon: Mail },
  notify_resolved: { label: 'Recovery email queued', tone: 'ok', icon: Mail },
  notify_upgrade: { label: 'Severity raised, email queued', tone: 'down', icon: Mail },
  notify_closed: { label: 'Closed email queued', tone: '', icon: Mail },
};

const JOB_TONE: Record<string, string> = { accepted: 'ok', pending: 'info', sending: 'info', failed: 'warn', exhausted: 'down', blocked: 'down', cancelled: '' };

export function IncidentDetail({ id, me }: { id: string; me: Me | null }) {
  const { data, error, reload } = usePoll<IncidentDetailData>(`/incidents/${encodeURIComponent(id)}`, 10_000);
  const [closing, setClosing] = useState(false);
  const [acking, setAcking] = useState(false);
  const [mail, setMail] = useState<Job | null>(null);
  const toast = useToast();

  if (!data) return error ? <Alert tone="down" title="Incident not found">{error.message}</Alert> : <Skeleton rows={8} />;
  const i = data.incident;
  const status = incidentStatus(i);
  const open = i.state === 'open';
  const end = i.resolvedAt ? Date.parse(i.resolvedAt) : Date.now();

  return (
    <div className="stack">
      <PageHeader
        title={
          <span className="row" style={{ gap: 10 }}>
            {i.service} – {i.operation}
            <StatusBadge status={status} />
          </span>
        }
        sub={
          <span className="row-wrap" style={{ gap: 10 }}>
            <Imp value={i.importance} />
            <span>{i.cluster}</span>
            <span>{i.kind === 'degraded' ? 'Slow responses' : 'Failures'}</span>
            <span className="mono">{i.id}</span>
          </span>
        }
        actions={
          canOperate(me) && (
            <>
              {open && !i.acknowledgedAt && (
                <button type="button" className="btn btn-primary" onClick={() => setAcking(true)}>
                  <UserCheck size={15} /> Acknowledge
                </button>
              )}
              {open && (
                <button type="button" className="btn btn-danger" onClick={() => setClosing(true)}>
                  <CircleSlash size={15} /> Close incident
                </button>
              )}
              <a className="btn" href={`#/monitors/${encodeURIComponent(i.checkId)}`}>
                View monitor
              </a>
            </>
          )
        }
      />

      <div className="grid grid-kpi">
        <div className="card kpi">
          <div className="kpi-label">Duration</div>
          <div className="kpi-value">{dur(end - Date.parse(i.firstFailureAt))}</div>
          <div className="kpi-foot">since first failure {localStamp(i.firstFailureAt)}</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Time to acknowledge</div>
          <div className="kpi-value">{i.acknowledgedAt ? dur(Date.parse(i.acknowledgedAt) - Date.parse(i.openedAt)) : '—'}</div>
          <div className="kpi-foot">{i.acknowledgedBy ? `by ${i.acknowledgedBy}` : 'Not acknowledged'}</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Failed checks</div>
          <div className="kpi-value">{i.failedChecks}</div>
          <div className="kpi-foot">last failure <Time iso={i.lastFailureAt} /></div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Emails sent</div>
          <div className="kpi-value">{data.notifications.filter((n) => n.state === 'accepted').length}</div>
          <div className="kpi-foot">to {i.notifiedGroups.length ? i.notifiedGroups.map((g) => (g.startsWith('owner:') ? g.slice(6) : g)).join(', ') : 'nobody yet'}</div>
        </div>
      </div>

      <div className="grid split" style={{ alignItems: 'start' }}>
        <div className="stack">
          <Card title="What happened">
            <dl className="facts">
              <dt data-tip="First affected scheduled check. The actual outage may have started after the previous success.">First affected check</dt>
              <dd>{localStamp(i.firstFailureAt)}</dd>
              <dt data-tip="When Pulse recorded the incident after the configured threshold was reached.">Incident recorded</dt>
              <dd>{localStamp(data.facts.reportedAt)}</dd>
              <dt data-tip="Additional HTTP attempts within scheduled checks. Mail delivery retries and manual checks are excluded.">Probe retries</dt>
              <dd>{data.facts.retries} across {data.facts.checks} scheduled checks {data.facts.partial && '(retained records only)'}</dd>
              <dt>Reason</dt>
              <dd>
                <span className="mono">{i.reasonCode ?? '—'}</span> {i.reasonClass && <span className="badge outline">{i.reasonClass}</span>}
              </dd>
              <dt>Detail</dt>
              <dd>{i.detail ?? '—'}</dd>
              <dt>Expected</dt>
              <dd>{i.expected ?? '—'}</dd>
              <dt>Observed</dt>
              <dd className="mono small">{i.observed ?? '—'}</dd>
              <dt>Last success before</dt>
              <dd>{i.lastSuccessBefore ? <>{localStamp(i.lastSuccessBefore)} · {dur(Date.parse(i.firstFailureAt)-Date.parse(i.lastSuccessBefore))} before the first affected check</> : 'No earlier success recorded'}</dd>
              <dt>Confirmation slot</dt>
              <dd>{localStamp(i.openedAt)}</dd>
              <dt>{i.state === 'closed' ? 'Closed' : 'Resolved'}</dt>
              <dd>
                {i.resolvedAt ? (
                  <>
                    {localStamp(i.resolvedAt)} by <strong>{i.resolvedBy === 'pulse' ? 'Pulse (checks passing again)' : (i.resolvedBy ?? '—')}</strong>
                    {i.resolution && <div className="small muted">{i.resolution}</div>}
                  </>
                ) : (
                  'Still open'
                )}
              </dd>
              {open && (
                <>
                  <dt>Next reminder</dt>
                  <dd>{i.nextReminderAt ? <Time iso={i.nextReminderAt} /> : 'None scheduled'}</dd>
                  <dt>Escalation</dt>
                  <dd>{i.escalatedAt ? `Escalated ${localStamp(i.escalatedAt)}` : i.escalateAt ? <>Due <Time iso={i.escalateAt} /></> : 'Not configured'}</dd>
                </>
              )}
              {data.check?.runbook && (
                <>
                  <dt>Runbook</dt>
                  <dd>
                    <a href={data.check.runbook} target="_blank" rel="noopener noreferrer">
                      {data.check.runbook}
                    </a>
                  </dd>
                </>
              )}
            </dl>
          </Card>

          <Card title="Investigation" desc="Suggested checks based on the reported error. Confirm the cause with the service owner.">
            <p>{data.facts.suggestion}</p>
            {data.facts.correlation && <p className="small muted">Correlation ID <code>{data.facts.correlation}</code></p>}
            {data.evidence.first && <details><summary className="drill">First affected check · {localStamp(data.evidence.first.scheduledAt)}</summary>
              <p>{data.evidence.first.detail}</p><Evidence d={data.evidence.first.diagnostics}/></details>}
            {data.evidence.latest && <details><summary className="drill">Latest problem · {localStamp(data.evidence.latest.scheduledAt)}</summary>
              <p>{data.evidence.latest.detail}</p><Evidence d={data.evidence.latest.diagnostics}/></details>}
          </Card>

          <Card title="Alert emails" desc="Who was emailed, when, and whether the mail server accepted it" flush>
            {data.notifications.length === 0 ? (
              <Empty icon={<Mail size={20} />} title="No emails for this incident" />
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th data-tip="Kind of message: opened, reminder, escalation, upgrade, resolved, closed or digest.">Type</th>
                      <th data-tip="Contact groups the message was addressed to.">Sent to</th>
                      <th data-tip="Current state. Hover a badge for its meaning.">Status</th>
                      <th data-tip="When the message was queued, in your time zone.">Created</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {data.notifications.map((n) => (
                      <tr key={n.id}>
                        <td>
                          <span className="badge outline">{n.event}</span>
                        </td>
                        <td className="small" style={{ maxWidth: 320 }}>
                          <div>{n.targetGroups.map((g) => (g.startsWith('owner:') ? `${g.slice(6)} (owner)` : g)).join(', ')}</div>
                          <div className="cell-sub">{n.recipients ? n.recipients.join(', ') : `${n.recipientCount} recipient${n.recipientCount === 1 ? '' : 's'}`}</div>
                        </td>
                        <td>
                          <span className={`badge ${JOB_TONE[n.state] ?? ''}`}>{n.state}</span>
                          {n.lastError && <div className="cell-sub" title={n.lastError}>{n.lastError.slice(0, 60)}</div>}
                        </td>
                        <td className="nowrap small">{localStamp(n.createdAt)}
                          <div className="cell-sub" data-tip="Acceptance by the mail transport does not confirm inbox delivery.">{n.acceptedAt ? 'Accepted '+localStamp(n.acceptedAt) : 'Not accepted yet'} · {n.attempts} delivery attempts</div>
                        </td>
                        <td className="right nowrap">
                          {n.body && (
                            <button type="button" className="link-btn small" onClick={() => setMail(n)}>
                              View
                            </button>
                          )}
                          {canOperate(me) && ['failed', 'exhausted', 'blocked'].includes(n.state) && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              style={{ marginLeft: 8 }}
                              onClick={async () => {
                                try {
                                  await post(`/notifications/${n.id}/retry`);
                                  toast('Email queued for another attempt');
                                  reload();
                                } catch (e) {
                                  toast(errorText(e), 'error');
                                }
                              }}
                            >
                              <RefreshCw size={13} /> Retry
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card title="Checks during the incident" flush>
            <div className="table-wrap" style={{ maxHeight: 360, overflowY: 'auto' }}>
              <table className="table">
                <thead>
                  <tr>
                    <th data-tip="When the check ran, in your device time zone.">Time (local)</th>
                    <th data-tip="ok passed; slow passed but over the response-time budget; fail got a wrong answer; error could not be verified (timeout, DNS, TLS, refused connection).">Outcome</th>
                    <th data-tip="Why the check did not pass, as a short code. Hover or open the row for the full error the API returned.">Reason</th>
                    <th className="right" data-tip="HTTP status code the API returned. Empty when no response was received.">HTTP</th>
                    <th className="right" data-tip="How long it took or lasted.">Duration</th>
                  </tr>
                </thead>
                <tbody>
                  {data.results.map((r, n) => (
                    <tr key={n}>
                      <td className="mono nowrap">{localStamp(r.scheduledAt)}</td>
                      <td>
                        <span className={`badge ${r.outcome === 'ok' ? 'ok' : r.outcome === 'slow' ? 'warn' : r.outcome === 'fail' ? 'down' : ''}`}>{r.outcome}</span>
                      </td>
                      <td>{Math.max(0,r.attempts-1)}</td><td className="mono small" data-tip={r.detail ?? undefined}>{r.reasonCode}</td>
                      <td className="right num">{r.httpStatus ?? '—'}</td>
                      <td className="right num">{r.durationMs} ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </div>

        <div className="stack">
          <ReviewCard incident={i} me={me} onSaved={reload} />
          <Card title="Timeline">
            <ol className="timeline">
              {data.events.map((e) => {
                const meta = EVENT[e.type] ?? { label: e.type, tone: '', icon: Check };
                const Icon = meta.icon;
                return (
                  <li key={e.id}>
                    <span className={`marker ${meta.tone}`}>
                      <Icon size={13} />
                    </span>
                    <div>
                      <div className="title">
                        {meta.label}
                        {e.actor && <span className="muted" style={{ fontWeight: 400 }}> · {e.actor}</span>}
                      </div>
                      <div className="xs muted">{localStamp(e.at)}</div>
                      {e.detail && (e.type === 'note' ? <div className="note">{e.detail}</div> : <div className="small muted">{e.detail}</div>)}
                    </div>
                  </li>
                );
              })}
            </ol>
            {canOperate(me) && <NoteBox id={i.id} onAdded={reload} />}
          </Card>
        </div>
      </div>

      {closing && (
        <ReasonDialog
          title="Close this incident"
          label="Why is it being closed?"
          confirm="Close incident"
          danger
          onClose={() => setClosing(false)}
          onSubmit={async (reason) => {
            await post(`/incidents/${i.id}/close`, { reason });
            toast('Incident closed. Groups already emailed are told it was closed.');
            reload();
          }}
        >
          <Alert tone="info">Use this when the alert is no longer useful, for example a false alarm or a retired API. If the check keeps failing, a new incident opens after the usual threshold.</Alert>
        </ReasonDialog>
      )}
      {acking && <AckDialog id={i.id} onClose={() => setAcking(false)} onDone={reload} />}
      {mail && (
        <Modal title={mail.subject} onClose={() => setMail(null)}>
          <div className="stack-sm">
            <div className="small muted">To: {mail.recipients ? mail.recipients.join(', ') : `${mail.recipientCount} recipients`}</div>
            <pre className="mail">{mail.body}</pre>
          </div>
        </Modal>
      )}
    </div>
  );
}

function AckDialog({ id, onClose, onDone }: { id: string; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const toast = useToast();
  return (
    <Modal
      title="Acknowledge incident"
      onClose={onClose}
      foot={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await post(`/incidents/${id}/ack`, { note });
                toast('Acknowledged. Reminder emails stop; escalation is cancelled.');
                onDone();
                onClose();
              } catch (e) {
                setErr(errorText(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            Acknowledge
          </button>
        </>
      }
    >
      <Field label="Note (optional)" hint="For example who is investigating or a ticket number" error={err}>
        {(fid) => <textarea id={fid} className="textarea" value={note} onChange={(e) => setNote(e.target.value)} autoFocus />}
      </Field>
    </Modal>
  );
}

function NoteBox({ id, onAdded }: { id: string; onAdded: () => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  return (
    <div className="stack-sm" style={{ marginTop: 14 }}>
      <textarea className="textarea" rows={2} placeholder="Add a note for the timeline…" aria-label="New note" value={text} onChange={(e) => setText(e.target.value)} />
      <div>
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy || !text.trim()}
          onClick={async () => {
            setBusy(true);
            try {
              await post(`/incidents/${id}/notes`, { text });
              setText('');
              onAdded();
            } catch (e) {
              toast(errorText(e), 'error');
            } finally {
              setBusy(false);
            }
          }}
        >
          <MessageSquare size={13} /> Add note
        </button>
      </div>
    </div>
  );
}

function ReviewCard({ incident, me, onSaved }: { incident: Incident; me: Me | null; onSaved: () => void }) {
  const [rootCause, setRootCause] = useState(incident.rootCause ?? '');
  const [resolution, setResolution] = useState(incident.resolution ?? '');
  const [fixedBy, setFixedBy] = useState(incident.fixedBy ?? '');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  useEffect(() => {
    setRootCause(incident.rootCause ?? '');
    setFixedBy(incident.fixedBy ?? '');
  }, [incident.rootCause, incident.fixedBy]);
  const dirty = rootCause !== (incident.rootCause ?? '') || resolution !== (incident.resolution ?? '') || fixedBy !== (incident.fixedBy ?? '');
  const editable = canOperate(me);
  return (
    <Card title="Review" desc={incident.reviewBy ? `Last updated by ${incident.reviewBy} ${localStamp(incident.reviewAt)}` : 'Record the cause and the fix for reports'}>
      <div className="stack">
        <Field label="Root cause">{(fid) => <textarea id={fid} className="textarea" rows={2} value={rootCause} disabled={!editable} onChange={(e) => setRootCause(e.target.value)} placeholder="e.g. Expired TLS certificate on the gateway" />}</Field>
        <Field label="Resolution">{(fid) => <textarea id={fid} className="textarea" rows={2} value={resolution} disabled={!editable} onChange={(e) => setResolution(e.target.value)} placeholder="What was done to fix it" />}</Field>
        <Field label="Fixed by" hint="Person or team who fixed it">
          {(fid) => <input id={fid} className="input" value={fixedBy} disabled={!editable} onChange={(e) => setFixedBy(e.target.value)} />}
        </Field>
        {editable && (
          <div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy || !dirty}
              onClick={async () => {
                setBusy(true);
                try {
                  await put(`/incidents/${incident.id}/review`, { rootCause, resolution, fixedBy });
                  toast('Review saved');
                  onSaved();
                } catch (e) {
                  toast(errorText(e), 'error');
                } finally {
                  setBusy(false);
                }
              }}
            >
              Save review
            </button>
          </div>
        )}
      </div>
    </Card>
  );
}
