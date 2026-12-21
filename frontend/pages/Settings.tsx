import { useState } from 'react';
import { Database, Download, FileUp, History, KeyRound, Mail, Pencil, Play, Plus, RotateCcw, ScrollText, Server, Trash2, Upload, Users } from 'lucide-react';
import { ApiError, canAdmin, canOperate, errorText, post, usePoll, type Issue, type Me } from '../services/api';
import { localStamp } from '../format';
import type { Entity, HistoryItem, Job, Meta } from '../types';
import { Alert, Card, ChipsInput, Drawer, Empty, Field, Modal, PageHeader, ReasonDialog, Segmented, Skeleton, Tabs, Time, go, useToast } from '../components';
import { useEntityWriter } from './Alerting';
import { HistoryTable } from './Monitors';

import { UsersAccess, MailDelivery } from './Access';
import { DatabaseStatus } from './Records';

type Json = Record<string, unknown>;
type Tab = 'users' | 'delivery' | 'owners' | 'auth' | 'hosts' | 'notifications' | 'database' | 'transfer' | 'history' | 'audit';

export function Settings({ me, tab }: { me: Me | null; tab?: string }) {
  const tabs: { id: Tab; label: React.ReactNode; show: boolean }[] = [
    { id: 'owners', label: <><Users size={15} /> Owner teams</>, show: true },
    { id: 'users', label: <><Users size={15} /> User access</>, show: canAdmin(me) },
    { id: 'delivery', label: <><Mail size={15} /> Mail settings</>, show: canOperate(me) },
    { id: 'auth', label: <><KeyRound size={15} /> Authentication</>, show: true },
    { id: 'hosts', label: <><Server size={15} /> Allowed hosts</>, show: true },
    { id: 'notifications', label: <><Mail size={15} /> Email delivery</>, show: true },
    { id: 'database', label: <><Database size={15} /> Database</>, show: canAdmin(me) },
    { id: 'transfer', label: <><FileUp size={15} /> Import and export</>, show: canAdmin(me) },
    { id: 'history', label: <><History size={15} /> Change history</>, show: true },
    { id: 'audit', label: <><ScrollText size={15} /> Audit log</>, show: canAdmin(me) },
  ];
  const visible = tabs.filter((t) => t.show);
  const current = (visible.find((t) => t.id === tab)?.id ?? 'owners') as Tab;
  return (
    <div>
      <PageHeader title="Settings" sub="Teams, credentials references, network limits, email delivery and the record of every change." />
      <Tabs value={current} onChange={(t) => go(`/settings/${t}`)} items={visible.map((t) => ({ id: t.id, label: t.label }))} />
      {current === 'owners' && <Owners me={me} />}
      {current === 'users' && <UsersAccess me={me} />}
      {current === 'delivery' && <MailDelivery me={me} />}
      {current === 'auth' && <AuthProfiles me={me} />}
      {current === 'hosts' && <Hosts me={me} />}
      {current === 'notifications' && <Notifications me={me} />}
      {current === 'database' && <DatabaseStatus />}
      {current === 'transfer' && <Transfer />}
      {current === 'history' && <ConfigHistory />}
      {current === 'audit' && <Audit />}
    </div>
  );
}

// ------------------------------------------------------------------ owners

function Owners({ me }: { me: Me | null }) {
  const { data, reload } = usePoll<{ items: Entity<{ email?: string[]; emailEnv?: string }>[] }>('/config/owner', 0);
  const [editing, setEditing] = useState<{ id: string; email: string[]; emailEnv: string; version?: number } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const w = useEntityWriter('owner', reload);
  if (!data) return <Skeleton />;
  return (
    <div className="stack">
      <div className="row">
        <p className="small muted">Owner teams are emailed for their monitors unless a monitor turns that off.</p>
        <span className="spacer" />
        {canAdmin(me) && (
          <button type="button" className="btn btn-primary" onClick={() => setEditing({ id: '', email: [], emailEnv: '' })}>
            <Plus size={15} /> New team
          </button>
        )}
      </div>
      <div className="card">
        {data.items.length === 0 ? (
          <Empty icon={<Users size={20} />} title="No owner teams" />
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Team</th>
                <th>Email</th>
                <th>Updated</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.items.map((o) => (
                <tr key={o.id}>
                  <td className="cell-title mono">{o.id}</td>
                  <td className="small">
                    {o.body.email?.length ? (o.body.email.every((x) => x === 'hidden') ? `${o.body.email.length} address(es)` : o.body.email.join(', ')) : '—'}
                    {o.body.emailEnv && <div className="cell-sub mono">from {o.body.emailEnv}</div>}
                  </td>
                  <td className="small">
                    <Time iso={o.updatedAt} /> · {o.updatedBy}
                  </td>
                  <td className="right nowrap">
                    {canAdmin(me) && (
                      <>
                        <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label={`Edit ${o.id}`} onClick={() => setEditing({ id: o.id, email: o.body.email ?? [], emailEnv: o.body.emailEnv ?? '', version: o.version })}>
                          <Pencil size={14} />
                        </button>
                        <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label={`Delete ${o.id}`} onClick={() => setDeleting(o.id)}>
                          <Trash2 size={14} />
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {!editing && w.banner}
      {editing && (
        <Drawer
          title={editing.version ? `Edit ${editing.id}` : 'New owner team'}
          onClose={() => {
            w.reset();
            setEditing(null);
          }}
          foot={
            <>
              <button type="button" className="btn" onClick={() => setEditing(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!editing.id}
                onClick={async () => {
                  const body: Json = {};
                  if (editing.email.length) body.email = editing.email;
                  if (editing.emailEnv.trim()) body.emailEnv = editing.emailEnv.trim();
                  if (await w.save(editing.id, body, editing.version)) setEditing(null);
                }}
              >
                Save team
              </button>
            </>
          }
        >
          <div className="stack">
            {w.banner}
            <Field label="Team id" hint={editing.version ? 'Cannot change' : 'Lowercase, e.g. platform-team'}>
              {(id) => <input id={id} className="input mono" value={editing.id} disabled={!!editing.version} onChange={(e) => setEditing({ ...editing, id: e.target.value.toLowerCase() })} />}
            </Field>
            <Field label="Email addresses">{(id) => <ChipsInput id={id} value={editing.email} onChange={(v) => setEditing({ ...editing, email: v })} />}</Field>
            <Field label="Or from environment variable" hint="Optional">
              {(id) => <input id={id} className="input mono" value={editing.emailEnv} onChange={(e) => setEditing({ ...editing, emailEnv: e.target.value.toUpperCase() })} />}
            </Field>
          </div>
        </Drawer>
      )}
      {deleting && <ReasonDialog title={`Delete team ${deleting}?`} label="Reason" confirm="Delete" danger onClose={() => setDeleting(null)} onSubmit={(n) => w.remove(deleting, n)} />}
    </div>
  );
}

// ------------------------------------------------------------------ authentication profiles

const AUTH_FIELDS: Record<string, { key: string; label: string; hint?: string }[]> = {
  none: [],
  apiKey: [
    { key: 'header', label: 'Header name', hint: 'e.g. X-API-Key' },
    { key: 'secretEnv', label: 'Secret variable', hint: 'Name of the variable or mounted secret file holding the key' },
  ],
  bearer: [{ key: 'secretEnv', label: 'Token variable' }],
  basic: [
    { key: 'usernameEnv', label: 'Username variable' },
    { key: 'passwordEnv', label: 'Password variable' },
  ],
  oauth2: [
    { key: 'tokenUrl', label: 'Token URL', hint: 'Or use Token URL variable' },
    { key: 'tokenUrlEnv', label: 'Token URL variable' },
    { key: 'clientIdEnv', label: 'Client id variable' },
    { key: 'clientSecretEnv', label: 'Client secret variable' },
    { key: 'scope', label: 'Scope' },
    { key: 'audience', label: 'Audience' },
  ],
};

function AuthProfiles({ me }: { me: Me | null }) {
  const { data, reload } = usePoll<{ items: Entity<Record<string, string>>[] }>('/config/auth', 0);
  const [editing, setEditing] = useState<{ id: string; body: Record<string, string>; version?: number } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const w = useEntityWriter('auth', reload);
  if (!data) return <Skeleton />;
  return (
    <div className="stack">
      <Alert tone="info">Pulse never stores secrets. A profile names the environment variable or mounted secret file that holds each credential; the values are read at run time.</Alert>
      <div className="row">
        <span className="spacer" />
        {canAdmin(me) && (
          <button type="button" className="btn btn-primary" onClick={() => setEditing({ id: '', body: { type: 'bearer' } })}>
            <Plus size={15} /> New profile
          </button>
        )}
      </div>
      <div className="card">
        {data.items.length === 0 ? (
          <Empty icon={<KeyRound size={20} />} title="No authentication profiles" />
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Profile</th>
                <th>Type</th>
                <th>Reads credentials from</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.items.map((a) => (
                <tr key={a.id}>
                  <td className="cell-title mono">{a.id}</td>
                  <td>
                    <span className="badge outline">{a.body.type}</span>
                  </td>
                  <td className="small mono">
                    {Object.entries(a.body)
                      .filter(([k]) => k !== 'type')
                      .map(([k, v]) => `${k}=${v}`)
                      .join('  ')}
                  </td>
                  <td className="right nowrap">
                    {canAdmin(me) && (
                      <>
                        <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label={`Edit ${a.id}`} onClick={() => setEditing({ id: a.id, body: { ...a.body }, version: a.version })}>
                          <Pencil size={14} />
                        </button>
                        <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label={`Delete ${a.id}`} onClick={() => setDeleting(a.id)}>
                          <Trash2 size={14} />
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {!editing && w.banner}
      {editing && (
        <Drawer
          title={editing.version ? `Edit ${editing.id}` : 'New authentication profile'}
          onClose={() => {
            w.reset();
            setEditing(null);
          }}
          foot={
            <>
              <button type="button" className="btn" onClick={() => setEditing(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!editing.id}
                onClick={async () => {
                  const body = Object.fromEntries(Object.entries(editing.body).filter(([k, v]) => k === 'type' || ((AUTH_FIELDS[editing.body.type] ?? []).some((f) => f.key === k) && v.trim())));
                  if (await w.save(editing.id, body, editing.version)) setEditing(null);
                }}
              >
                Save profile
              </button>
            </>
          }
        >
          <div className="stack">
            {w.banner}
            <Field label="Profile id" hint={editing.version ? 'Cannot change' : 'e.g. reference-api-key'}>
              {(id) => <input id={id} className="input mono" value={editing.id} disabled={!!editing.version} onChange={(e) => setEditing({ ...editing, id: e.target.value.toLowerCase() })} />}
            </Field>
            <div className="field">
              <span className="field-label">Type</span>
              <Segmented label="Type" value={editing.body.type} onChange={(t) => setEditing({ ...editing, body: { ...editing.body, type: t } })} items={['apiKey', 'bearer', 'basic', 'oauth2', 'none'].map((t) => ({ id: t, label: t }))} />
            </div>
            {(AUTH_FIELDS[editing.body.type] ?? []).map((f) => (
              <Field key={f.key} label={f.label} hint={f.hint}>
                {(id) => <input id={id} className="input mono" value={editing.body[f.key] ?? ''} onChange={(e) => setEditing({ ...editing, body: { ...editing.body, [f.key]: f.key.endsWith('Env') ? e.target.value.toUpperCase() : e.target.value } })} />}
              </Field>
            ))}
          </div>
        </Drawer>
      )}
      {deleting && <ReasonDialog title={`Delete profile ${deleting}?`} label="Reason" confirm="Delete" danger onClose={() => setDeleting(null)} onSubmit={(n) => w.remove(deleting, n)} />}
    </div>
  );
}

// ------------------------------------------------------------------ allowed hosts

function Hosts({ me }: { me: Me | null }) {
  const { data, reload } = usePoll<{ entity: Entity<{ environment: string; network: { allowedHosts: string[] } & Json }> }>('/config/settings/general', 0);
  const meta = usePoll<Meta>('/meta', 0).data;
  const [hosts, setHosts] = useState<string[] | null>(null);
  const w = useEntityWriter('settings', reload);
  if (!data || !meta) return <Skeleton />;
  const e = data.entity;
  const current = hosts ?? e.body.network.allowedHosts;
  return (
    <div className="stack" style={{ maxWidth: 860 }}>
      <Alert tone="info">
        Pulse only calls hosts on this list. A leading <span className="mono">*.</span> matches any sub-domain, e.g. <span className="mono">*.apps.example.internal</span>.
        {meta.hostCeiling.length > 0 && <> The platform also limits calls to: <span className="mono">{meta.hostCeiling.join(', ')}</span>; this list can only narrow that.</>}
      </Alert>
      {w.banner}
      <Card title={`Allowed hosts for ${e.body.environment.toUpperCase()}`} desc={`Version ${e.version}, updated ${localStamp(e.updatedAt)} by ${e.updatedBy}`}>
        <div className="stack">
          {canAdmin(me) ? <ChipsInput value={current} onChange={setHosts} placeholder="host.example.internal or *.example.internal" /> : <div className="row-wrap">{current.map((h) => <span className="chip mono" key={h}>{h}</span>)}</div>}
          {canAdmin(me) && (
            <div className="row">
              <button type="button" className="btn btn-primary btn-sm" disabled={!hosts} onClick={async () => (await w.save('general', { ...e.body, network: { ...e.body.network, allowedHosts: current } }, e.version, 'allowed hosts updated')) && setHosts(null)}>
                Save hosts
              </button>
              {hosts && (
                <button type="button" className="btn btn-sm" onClick={() => setHosts(null)}>
                  Discard changes
                </button>
              )}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}

// ------------------------------------------------------------------ email delivery

function Notifications({ me }: { me: Me | null }) {
  const [state, setState] = useState('');
  const { data, reload } = usePoll<{ items: Job[] }>(`/notifications${state ? `?state=${state}` : ''}`, 15_000);
  const [mail, setMail] = useState<Job | null>(null);
  const toast = useToast();
  if (!data) return <Skeleton />;
  return (
    <div className="stack">
      <div className="row">
        <p className="small muted">Every alert email, its recipients and whether the mail server accepted it. Delivery uses SMTP directly and does not depend on the systems being monitored.</p>
        <span className="spacer" />
        <select className="select" style={{ width: 170 }} value={state} onChange={(e) => setState(e.target.value)} aria-label="Delivery state">
          <option value="">All states</option>
          <option value="accepted">Delivered</option>
          <option value="pending">Queued</option>
          <option value="failed">Failed (retrying)</option>
          <option value="exhausted">Gave up</option>
          <option value="blocked">Blocked</option>
        </select>
      </div>
      <div className="card">
        {data.items.length === 0 ? (
          <Empty icon={<Mail size={20} />} title="No emails" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Created (local)</th>
                  <th>Subject</th>
                  <th>Recipients</th>
                  <th>State</th>
                  <th className="right">Attempts</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {data.items.map((n) => (
                  <tr key={n.id}>
                    <td className="nowrap small">{localStamp(n.createdAt)}</td>
                    <td style={{ maxWidth: 380 }}>
                      <div className="truncate cell-title">{n.subject}</div>
                      {n.incidentId && (
                        <a className="cell-sub" href={`#/incidents/${n.incidentId}`}>
                          {n.incidentId}
                        </a>
                      )}
                    </td>
                    <td className="small" style={{ maxWidth: 300 }}>
                      <div>{n.targetGroups.map((g) => (g.startsWith('owner:') ? `${g.slice(6)} (owner)` : g)).join(', ')}</div>
                      <div className="cell-sub truncate">{n.recipients ? n.recipients.join(', ') : `${n.recipientCount} recipients`}</div>
                    </td>
                    <td>
                      <span className={`badge ${n.state === 'accepted' ? 'ok' : ['exhausted', 'blocked'].includes(n.state) ? 'down' : n.state === 'failed' ? 'warn' : 'info'}`}>{n.state}</span>
                      {n.lastError && <div className="cell-sub">{n.lastError.slice(0, 70)}</div>}
                    </td>
                    <td className="right num">
                      {n.attempts}/{n.maxAttempts}
                    </td>
                    <td className="right nowrap">
                      {canOperate(me) && ['failed', 'exhausted', 'blocked'].includes(n.state) && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={async () => {
                            try {
                              await post(`/notifications/${n.id}/retry`);
                              toast('Queued for another attempt');
                              reload();
                            } catch (e) {
                              toast(errorText(e), 'error');
                            }
                          }}
                        >
                          <RotateCcw size={13} /> Retry
                        </button>
                      )}
                      {n.body && (
                        <button type="button" className="link-btn small" style={{ marginLeft: 8 }} onClick={() => setMail(n)}>
                          View
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {mail && (
        <Modal title={mail.subject} onClose={() => setMail(null)}>
          <pre className="mail">{mail.body}</pre>
        </Modal>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ import / export

interface ImportResult {
  changes: { kind: string; id: string; action: string; version: number }[];
  warnings: Issue[];
  dryRun: boolean;
}

function Transfer() {
  const [yaml, setYaml] = useState('');
  const [replace, setReplace] = useState(false);
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const toast = useToast();
  const run = async (dryRun: boolean) => {
    setErr(null);
    setIssues([]);
    try {
      const r = await post<ImportResult>('/config/import', { yaml, replace, dryRun, note: note || undefined });
      if (dryRun) setPreview(r);
      else {
        toast(`Imported: ${r.changes.length} change${r.changes.length === 1 ? '' : 's'} applied`);
        setPreview(null);
        setYaml('');
      }
    } catch (e) {
      if (e instanceof ApiError) setIssues(e.issues);
      setErr(errorText(e));
    }
  };
  return (
    <div className="grid grid-2" style={{ alignItems: 'start' }}>
      <Card title="Export" desc="The whole configuration as one YAML file: monitors, policies, routing rules, contact points, owners and authentication profiles (no secrets).">
        <div className="stack">
          <p className="small muted">Use it for backups, peer review in Git, or to copy monitors between environments.</p>
          <div>
            <a className="btn btn-primary" href="/api/v1/config/export" download>
              <Download size={15} /> Download YAML
            </a>
          </div>
        </div>
      </Card>
      <Card title="Import" desc="Validate first; nothing changes until you apply.">
        <div className="stack">
          {err && (
            <Alert tone="down" title={err}>
              {issues.length > 0 && (
                <ul>
                  {issues.slice(0, 15).map((i, n) => (
                    <li key={n}>
                      <span className="mono xs">{i.path}</span> – {i.message}
                    </li>
                  ))}
                </ul>
              )}
            </Alert>
          )}
          <div className="row">
            <label className="btn btn-sm">
              <Upload size={13} /> Choose file
              <input
                type="file"
                accept=".yaml,.yml,.json"
                hidden
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  if (f) setYaml(await f.text());
                  setPreview(null);
                }}
              />
            </label>
            <span className="small muted">or paste below</span>
          </div>
          <textarea className="textarea code" rows={10} value={yaml} onChange={(e) => (setYaml(e.target.value), setPreview(null))} placeholder="version: 1&#10;environment: …" aria-label="Configuration YAML" />
          <label className="check">
            <input type="checkbox" checked={replace} onChange={(e) => (setReplace(e.target.checked), setPreview(null))} /> Replace: delete anything not in the file
          </label>
          <Field label="Change note">{(id) => <input id={id} className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Quarterly catalogue review" />}</Field>
          {preview && (
            <Alert tone={preview.changes.length ? 'info' : 'ok'} title={preview.changes.length ? `${preview.changes.length} change${preview.changes.length === 1 ? '' : 's'} will be applied` : 'No changes – the configuration already matches'}>
              <ul>
                {preview.changes.slice(0, 30).map((c) => (
                  <li key={`${c.kind}/${c.id}`}>
                    {c.action} {c.kind} <span className="mono">{c.id}</span>
                  </li>
                ))}
              </ul>
              {preview.warnings.length > 0 && <div className="small">Warnings: {preview.warnings.map((w) => w.message).join('; ')}</div>}
            </Alert>
          )}
          <div className="row">
            <button type="button" className="btn" disabled={!yaml.trim()} onClick={() => void run(true)}>
              Validate
            </button>
            <button type="button" className="btn btn-primary" disabled={!preview || !preview.changes.length} onClick={() => void run(false)}>
              <Play size={14} /> Apply import
            </button>
          </div>
        </div>
      </Card>
    </div>
  );
}

// ------------------------------------------------------------------ history and audit

function ConfigHistory() {
  const [kind, setKind] = useState('');
  const { data } = usePoll<{ items: HistoryItem[] }>(`/config/history?limit=200${kind ? `&kind=${kind}` : ''}`, 30_000);
  return (
    <div className="stack">
      <div className="row">
        <p className="small muted">Every configuration change with who made it, when, the note given, and the full definition at that version.</p>
        <span className="spacer" />
        <select className="select" style={{ width: 180 }} value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Kind">
          <option value="">Everything</option>
          <option value="monitor">Monitors</option>
          <option value="policy">Policies</option>
          <option value="route">Routing rules</option>
          <option value="contact">Contact points</option>
          <option value="owner">Owner teams</option>
          <option value="auth">Authentication</option>
          <option value="settings">Settings</option>
        </select>
      </div>
      {data ? <HistoryTable items={data.items} showEntity /> : <Skeleton />}
    </div>
  );
}

interface AuditRow {
  id: string;
  at: string;
  actor: string;
  actorRole: string | null;
  action: string;
  target: string | null;
  detail: unknown;
  correlationId: string | null;
}

function Audit() {
  const [page, setPage] = useState(0);
  const { data } = usePoll<{ items: AuditRow[] }>(`/audit?limit=100&offset=${page * 100}`, 30_000);
  if (!data) return <Skeleton />;
  return (
    <div className="stack">
      <p className="small muted">Every action taken by a person or by Pulse: sign-ins with changes, acknowledgements, silences, exports and configuration changes.</p>
      <div className="card">
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>When (local)</th>
                <th>Who</th>
                <th>Action</th>
                <th>Target</th>
                <th>Detail</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((a) => (
                <tr key={a.id}>
                  <td className="nowrap small">{localStamp(a.at)}</td>
                  <td className="small">
                    {a.actor}
                    {a.actorRole && <div className="cell-sub">{a.actorRole}</div>}
                  </td>
                  <td className="mono small">{a.action}</td>
                  <td className="mono small">{a.target ?? '—'}</td>
                  <td className="small muted" style={{ maxWidth: 420 }}>
                    <div className="truncate" title={typeof a.detail === 'string' ? a.detail : JSON.stringify(a.detail)}>
                      {typeof a.detail === 'string' ? a.detail : JSON.stringify(a.detail)}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="card-foot">
          <button type="button" className="btn btn-sm" disabled={page === 0} onClick={() => setPage(page - 1)}>
            Newer
          </button>
          <button type="button" className="btn btn-sm" disabled={data.items.length < 100} onClick={() => setPage(page + 1)}>
            Older
          </button>
          <span className="small muted">Page {page + 1}</span>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ demo controls (local mode only)

interface DemoTargets {
  modes: string[];
  targets: { id: string; label: string; mode: string; hits: number }[];
}

export function Demo({ me }: { me: Me | null }) {
  const { data, reload } = usePoll<DemoTargets>('/demo/targets', 5_000);
  const mail = usePoll<{ items: { id: string; at: string; recipients: string[]; subject: string; body: string }[] }>('/demo/mail', 5_000).data;
  const [open, setOpen] = useState<{ subject: string; body: string; recipients: string[] } | null>(null);
  const toast = useToast();
  if (!me?.demoControls) return <Alert tone="info">Demo controls are available only in local mode.</Alert>;
  if (!data) return <Skeleton />;
  const act = async (path: string, body: unknown, msg: string) => {
    try {
      await post(path, body);
      toast(msg);
      reload();
    } catch (e) {
      toast(errorText(e), 'error');
    }
  };
  return (
    <div className="stack">
      <PageHeader
        title="Demo controls"
        sub="Local mode only. Make the built-in test APIs fail or slow down to see incidents, emails and recovery end to end. Emails are captured here and never sent."
        actions={
          canOperate(me) && (
            <>
              <button type="button" className="btn" onClick={() => void act('/demo/run-now', {}, 'All monitors will run on the next scheduler tick')}>
                <Play size={15} /> Run all checks now
              </button>
              <button type="button" className="btn" onClick={() => void act('/demo/reset', {}, 'All test APIs are healthy again')}>
                <RotateCcw size={15} /> Reset all
              </button>
            </>
          )
        }
      />
      <div className="grid grid-2" style={{ alignItems: 'start' }}>
        <Card title="Test APIs" flush>
          <table className="table">
            <thead>
              <tr>
                <th>API</th>
                <th>Behaviour</th>
                <th className="right">Requests</th>
              </tr>
            </thead>
            <tbody>
              {data.targets.map((t) => (
                <tr key={t.id}>
                  <td>
                    <div className="cell-title">{t.label}</div>
                    <div className="cell-sub mono">{t.id}</div>
                  </td>
                  <td>
                    <select className="select" style={{ height: 30 }} value={t.mode} disabled={!canOperate(me)} aria-label={`Behaviour of ${t.label}`} onChange={(e) => void act(`/demo/targets/${t.id}`, { mode: e.target.value }, `${t.label}: ${e.target.value}`)}>
                      {data.modes.map((m) => (
                        <option key={m}>{m}</option>
                      ))}
                    </select>
                  </td>
                  <td className="right num">{t.hits}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
        <Card title="Captured email" desc="What would have been sent" flush>
          {!mail?.items.length ? (
            <Empty icon={<Mail size={20} />} title="No email yet" />
          ) : (
            <ul className="list">
              {mail.items.map((m) => (
                <li key={m.id} className="link" onClick={() => setOpen(m)}>
                  <Mail size={15} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="truncate strong small">{m.subject}</div>
                    <div className="xs muted truncate">To {Array.isArray(m.recipients) ? m.recipients.join(', ') : String(m.recipients)}</div>
                  </div>
                  <span className="xs muted nowrap">
                    <Time iso={m.at} />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
      {open && (
        <Modal title={open.subject} onClose={() => setOpen(null)}>
          <div className="stack-sm">
            <div className="small muted">To: {Array.isArray(open.recipients) ? open.recipients.join(', ') : String(open.recipients)}</div>
            <pre className="mail">{open.body}</pre>
          </div>
        </Modal>
      )}
    </div>
  );
}
