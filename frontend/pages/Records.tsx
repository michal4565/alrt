import { useMemo, useState } from 'react';
import { Database, Download, RefreshCw, RotateCcw } from 'lucide-react';
import { canAdmin, errorText, post, usePoll, type Me } from '../services/api';
import { dur, localStamp } from '../format';
import { Alert, Card, Empty, Kpi, Segmented, Skeleton, Time, useToast } from '../components';

export interface SyncStatus {
  store: string;
  enabled: boolean;
  target: string | null;
  intervalSeconds: number;
  online: boolean | null;
  pending: number;
  stuck: number;
  oldestPendingAt: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastCopied: number;
  totalCopied: number;
  lastError: string | null;
  restorePending: boolean;
  running: boolean;
}

/** Settings → Database: where data is kept, and how the copy to the database is doing. */
export function DatabaseStatus() {
  const { data, error, reload } = usePoll<SyncStatus>('/database', 15_000);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  if (!data) return error ? <Alert tone="down" title="Status unavailable">{error.message}</Alert> : <Skeleton rows={4} />;

  const act = async (path: string, done: string) => {
    setBusy(true);
    try {
      const r = await post<SyncStatus>(path);
      if (r.online === false) toast(`The database cannot be reached: ${r.lastError ?? 'no answer'}. Changes stay on this machine.`, 'error');
      else toast(r.pending ? `${done}; ${r.pending.toLocaleString()} still waiting` : done);
      await reload();
    } catch (e) {
      toast(errorText(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  const every = data.intervalSeconds >= 120 ? `${Math.round(data.intervalSeconds / 60)} minutes` : `${data.intervalSeconds} seconds`;
  const state = !data.enabled ? 'Off' : data.online === null ? 'Starting' : data.online ? 'Reachable' : 'Not reachable';
  const tone = !data.enabled ? undefined : data.online === false ? 'down' : data.stuck ? 'warn' : data.online ? 'ok' : undefined;

  return (
    <div className="stack">
      {!data.enabled ? (
        <Alert tone="info" title="The database is off">
          Everything is kept on this machine only, in <code>{data.store}</code>. Nothing is sent anywhere. To copy data to the database, set <code>PULSE_DATABASE=on</code> with the
          <code> POSTGRES_*</code> settings and restart. Everything already kept here is then copied the first time.
        </Alert>
      ) : data.online === false ? (
        <Alert tone="warn" title="The database cannot be reached">
          Pulse keeps working and saves every change on this machine. They are copied as soon as the database answers again. Last problem: {data.lastError}
        </Alert>
      ) : data.restorePending ? (
        <Alert tone="warn" title="Waiting to load saved settings">
          This machine started with an empty store while the database was unreachable. Settings and history saved in the database are loaded at the first successful copy.
        </Alert>
      ) : null}

      <div className="grid grid-kpi">
        <Kpi label="Database" value={state} tone={tone} icon={<Database size={16} />} foot={data.target ?? 'Data stays on this machine'} />
        <Kpi label="Waiting to be copied" value={data.enabled ? data.pending.toLocaleString() : '—'} tone={data.pending > 5000 ? 'warn' : undefined} foot={data.oldestPendingAt ? `Oldest change ${localStamp(data.oldestPendingAt)}` : 'Nothing waiting'} />
        <Kpi label="Last copy" value={data.lastSuccessAt ? <Time iso={data.lastSuccessAt} /> : '—'} foot={data.enabled ? `${data.lastCopied.toLocaleString()} rows; copied every ${every}` : 'Off'} />
        <Kpi label="Could not be copied" value={data.enabled ? data.stuck : '—'} tone={data.stuck ? 'warn' : undefined} foot={data.stuck ? 'Tried five times; see the log' : 'None'} />
      </div>

      <Card
        title="How data is kept"
        desc="Pulse always works from its own store, so it keeps running when the database is down"
        actions={
          <>
              {data.stuck > 0 && (
                <button type="button" className="btn btn-sm" disabled={busy} onClick={() => act('/database/retry', 'Changes queued again')} data-tip="Try the changes that failed five times again, after the cause was fixed.">
                  <RotateCcw size={13} /> Try failed changes again
                </button>
              )}
              <button type="button" className="btn btn-sm btn-primary" disabled={busy || !data.enabled} onClick={() => act('/database/sync', 'Copied to the database')} data-tip="Copy what is waiting now instead of at the next scheduled copy.">
                <RefreshCw size={13} /> Copy now
              </button>
          </>
        }
      >
        <dl className="facts">
          <dt>Kept on this machine in</dt>
          <dd>
            <code>{data.store}</code>
            <div className="muted small">On a laptop this folder is ignored by git and left out of the container image. In OpenShift it is the mounted volume.</div>
          </dd>
          <dt>Copied to</dt>
          <dd>{data.enabled ? data.target : <span className="muted">Nothing (PULSE_DATABASE=off)</span>}</dd>
          <dt>How often</dt>
          <dd>{data.enabled ? `Every ${every}, over a connection that is opened for the copy and closed straight after` : '—'}</dd>
          <dt>History</dt>
          <dd>
            This machine keeps recent data and clears older raw checks to stay small. The database keeps everything: clearing here is never copied. Reports read from the database.
          </dd>
          <dt>Last attempt</dt>
          <dd>{data.lastAttemptAt ? localStamp(data.lastAttemptAt) : '—'}</dd>
          <dt>Copied since start</dt>
          <dd>{data.totalCopied.toLocaleString()} rows</dd>
        </dl>
      </Card>
    </div>
  );
}

type Kind = 'apis' | 'work' | 'users' | 'user-apis';
const KINDS: { id: Kind; label: string; admin: boolean; desc: string }[] = [
  { id: 'apis', label: 'API history', admin: false, desc: 'Every API: checks, failures, availability, response time, incidents, downtime and work notes' },
  { id: 'work', label: 'Incident work log', admin: false, desc: 'What was done about each incident: who acknowledged, notes, root cause, fix and who fixed it' },
  { id: 'users', label: 'People', admin: true, desc: 'Sign-ins, time active, pages viewed, changes made and the APIs each person spent time on' },
  { id: 'user-apis', label: 'Time per API', admin: true, desc: 'How long each person spent on each API page' },
];
const PERIODS = [
  { id: '7', label: '7 days' },
  { id: '30', label: '30 days' },
  { id: '90', label: '90 days' },
  { id: '365', label: '1 year' },
];
const LABELS: Record<string, string> = {
  api: 'API', apiName: 'Service – operation', checks: 'Checks', passed: 'Passed', slow: 'Slow', failed: 'Failed', couldNotCheck: 'Not checked',
  availabilityPercent: 'Availability %', averageMs: 'Average ms', p95Ms: 'p95 ms', incidents: 'Incidents', stillOpen: 'Open', minutesDown: 'Minutes down',
  workNotes: 'Notes', lastFailure: 'Last failure', incident: 'Incident', importance: 'Importance', state: 'State', opened: 'Opened', resolved: 'Resolved',
  minutesOpen: 'Minutes open', acknowledgedBy: 'Acknowledged by', resolvedBy: 'Resolved by', fixedBy: 'Fixed by', rootCause: 'Root cause', resolution: 'Resolution',
  reviewedBy: 'Reviewed by', noteCount: 'Notes', notes: 'Work notes', user: 'User', name: 'Name', role: 'Role', signIns: 'Sign-ins', minutesActive: 'Minutes active',
  pagesViewed: 'Pages viewed', changesMade: 'Changes made', apisViewed: 'APIs viewed most', lastSeen: 'Last seen', minutes: 'Minutes', views: 'Views',
  firstViewed: 'First viewed', lastViewed: 'Last viewed',
};
const DATE_COLS = new Set(['lastFailure', 'opened', 'resolved', 'lastSeen', 'firstViewed', 'lastViewed']);
const NUM_COLS = new Set(['checks', 'passed', 'slow', 'failed', 'couldNotCheck', 'availabilityPercent', 'averageMs', 'p95Ms', 'incidents', 'stillOpen', 'minutesDown', 'workNotes', 'minutesOpen', 'noteCount', 'signIns', 'minutesActive', 'pagesViewed', 'changesMade', 'minutes', 'views']);

type Result = { kind: Kind; title: string; from: string; to: string; source: 'database' | 'local'; note: string | null; rows: Record<string, unknown>[] };

/** Reports read from the database (full history), with this machine as the fallback. */
export function DatabaseReports({ me }: { me: Me | null }) {
  const kinds = KINDS.filter((k) => !k.admin || canAdmin(me));
  const [kind, setKind] = useState<Kind>('apis');
  const [days, setDays] = useState('30');
  const from = useMemo(() => new Date(Date.now() - Number(days) * 86_400_000).toISOString(), [days]);
  const query = `/records/${kind}?from=${encodeURIComponent(from)}`;
  const { data, error, loading } = usePoll<Result>(query, 0);
  const meta = KINDS.find((k) => k.id === kind)!;
  const cols = data?.rows[0] ? Object.keys(data.rows[0]) : [];

  return (
    <Card
      className="records"
      title="Records"
      desc={meta.desc}
      flush
      actions={
        <>
          <Segmented label="Period" value={days} onChange={setDays} items={PERIODS} />
          <a className="btn btn-sm" href={`/api/v1${query}&format=csv`} data-tip="Download this report as a spreadsheet file (CSV).">
            <Download size={13} /> CSV
          </a>
        </>
      }
      foot={
        data ? (
          <span className="small muted">
            {data.source === 'database' ? 'Read from the database (full history).' : 'Read from this machine.'} {data.note}
          </span>
        ) : null
      }
    >
      <div className="records-pick">
        <Segmented label="Report" value={kind} onChange={setKind} items={kinds.map((k) => ({ id: k.id, label: k.label, title: k.desc }))} />
      </div>
      {!data || (loading && data.kind !== kind) ? (
        error ? <Alert tone="down" title="The report could not be produced">{error.message}</Alert> : <Skeleton rows={5} />
      ) : data.rows.length === 0 ? (
        <Empty title="Nothing recorded in this period" />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                {cols.map((c) => (
                  <th key={c} className={NUM_COLS.has(c) ? 'right' : undefined}>
                    {LABELS[c] ?? c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r, i) => (
                <tr key={i}>
                  {cols.map((c) => (
                    <td key={c} className={NUM_COLS.has(c) ? 'right num' : c === 'notes' || c === 'rootCause' || c === 'resolution' || c === 'apisViewed' ? 'small' : undefined} style={c === 'notes' ? { minWidth: 320, maxWidth: 520 } : undefined}>
                      {cell(c, r[c])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function cell(col: string, v: unknown) {
  if (v == null || v === '') return <span className="muted">—</span>;
  if (DATE_COLS.has(col)) return <span className="nowrap">{localStamp(String(v))}</span>;
  if (col === 'minutesActive' || col === 'minutes' || col === 'minutesDown' || col === 'minutesOpen') return Number(v) >= 60 ? dur(Number(v) * 60_000) : String(v);
  if (typeof v === 'number') return v.toLocaleString();
  return String(v);
}
