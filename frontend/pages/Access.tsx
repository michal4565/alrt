import { AlertEditor } from '../components/AlertEditor';
import { localStamp } from '../format';
import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, CheckCircle2, CircleSlash, KeyRound, LogOut, Plus, RotateCcw, Send, ShieldCheck, Trash2, XCircle } from 'lucide-react';
import { ROLE_NAME, canAdmin, del, errorText, patch, post, put, usePoll, type Me } from '../services/api';
import type { MailConfig, MailStatus, PulseUser, Role } from '../types';
import { Alert, Card, Drawer, Empty, Field, Modal, Skeleton, Switch, Time, useToast } from '../components';

const ROLES: Role[] = ['viewer', 'operator', 'admin'];
const ROLE_HELP: Record<Role, string> = {
  viewer: 'Sees dashboards, monitors, incidents and reports. Cannot change anything.',
  operator: 'Manages API monitors, runs checks, handles incidents and schedules maintenance.',
  admin: 'All Editor actions, plus user access, alert policies, credentials, allowed hosts and email settings.',
};

// ------------------------------------------------------------------ people

interface UsersResponse {
  items: PulseUser[];
  sessions: { id: string; username: string; createdAt: string; lastSeenAt: string; ip: string | null; via: string }[];
  roles: Record<Role, string>;
  mode: string;
  groups: Record<Role, string[]>;
  bootstrapAdmins: string[];
  defaultRole: Role | null;
}

export function UsersAccess({ me }: { me: Me | null }) {
  const { data, error, reload } = usePoll<UsersResponse>('/users', 30_000);
  const [editing, setEditing] = useState<PulseUser | null>(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<PulseUser | null>(null);
  const toast = useToast();
  if (error) return <Alert tone="down">{error.message}</Alert>;
  if (!data) return <Skeleton />;
  const online = new Set(data.sessions.map((s) => s.username));
  const counts = Object.fromEntries(ROLES.map((r) => [r, data.items.filter((u) => u.role === r).length])) as Record<Role, number>;
  return (
    <div className="stack">
      <div className="grid grid-3">
        {ROLES.map((r) => (
          <div key={r} className="card" style={{ padding: '14px 16px' }}>
            <div className="row" style={{ gap: 8 }}>
              <span className={`role-tag ${r}`}>{ROLE_NAME[r]}</span>
              <strong style={{ fontSize: 20, marginLeft: 'auto' }}>{counts[r]}</strong>
            </div>
            <p className="small muted" style={{ margin: '8px 0 0' }}>
              {ROLE_HELP[r]}
            </p>
            <p className="xs muted" style={{ margin: '6px 0 0' }}>
              Directory groups: {data.groups[r].length ? <span className="mono">{data.groups[r].join(', ')}</span> : 'none set'}
            </p>
          </div>
        ))}
      </div>
      <Alert tone="info">
        People get their role from their directory groups when they sign in. An administrator can set a different role for one person here, which takes priority, or turn their access off. Changing either signs that person out.
        {data.bootstrapAdmins.length > 0 && (
          <>
            {' '}
            Always administrators (PULSE_ADMINS): <span className="mono">{data.bootstrapAdmins.join(', ')}</span>.
          </>
        )}
        {data.defaultRole && <> Anyone else who signs in gets {ROLE_NAME[data.defaultRole]}.</>}
      </Alert>
      <Card
        title="People"
        desc={`${data.items.length} known · ${online.size} signed in now`}
        flush
        actions={
          canAdmin(me) && (
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setAdding(true)}>
              <Plus size={14} /> Add person
            </button>
          )
        }
      >
        {data.items.length === 0 ? (
          <Empty title="Nobody has signed in yet" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Person</th>
                  <th>Email</th>
                  <th>Role</th>
                  <th>Source</th>
                  <th>Last sign-in</th>
                  <th className="right">Sign-ins</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {data.items.map((u) => (
                  <tr key={u.id} style={u.disabled ? { opacity: 0.6 } : undefined}>
                    <td>
                      <div className="row" style={{ gap: 8 }}>
                        <i className="dot-sm" style={{ background: online.has(u.username) ? 'var(--ok)' : 'var(--surface-3)' }} title={online.has(u.username) ? 'Signed in' : 'Not signed in'} />
                        <div style={{ minWidth: 0 }}>
                          <div className="cell-title">{u.name ?? u.username}</div>
                          <div className="cell-sub mono">{u.username}</div>
                        </div>
                      </div>
                    </td>
                    <td className="small">{u.email ?? <span className="muted">–</span>}</td>
                    <td>
                      {u.disabled ? (
                        <span className="badge down">Access off</span>
                      ) : u.role ? (
                        <span className={`role-tag ${u.role}`}>{ROLE_NAME[u.role]}</span>
                      ) : (
                        <span className="muted small">No access</span>
                      )}
                      {u.roleOverride && !u.disabled && <div className="xs muted">set by administrator</div>}
                    </td>
                    <td className="small">{u.source}</td>
                    <td className="small nowrap">{u.lastLoginAt ? <Time iso={u.lastLoginAt} /> : <span className="muted">never</span>}</td>
                    <td className="right num">{u.loginCount}</td>
                    <td className="right nowrap">
                      {canAdmin(me) && (
                        <>
                          <button type="button" className="btn btn-sm" onClick={() => setEditing(u)}>
                            Change
                          </button>
                          {online.has(u.username) && u.username !== me?.actor && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon btn-sm"
                              title="Sign this person out"
                              aria-label={`Sign out ${u.username}`}
                              onClick={async () => {
                                try {
                                  await post(`/users/${encodeURIComponent(u.username)}/sign-out`);
                                  toast(`${u.username} signed out`);
                                  void reload();
                                } catch (e) {
                                  toast(errorText(e), 'error');
                                }
                              }}
                            >
                              <LogOut size={14} />
                            </button>
                          )}
                          {u.username !== me?.actor && (
                            <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label={`Remove ${u.username}`} onClick={() => setRemoving(u)}>
                              <Trash2 size={14} />
                            </button>
                          )}
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {data.sessions.length > 0 && (
        <Card title="Signed in now" flush>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Person</th>
                  <th>Signed in</th>
                  <th>Last activity</th>
                  <th>From</th>
                </tr>
              </thead>
              <tbody>
                {data.sessions.map((s) => (
                  <tr key={s.id}>
                    <td className="mono small">{s.username}</td>
                    <td className="small">
                      <Time iso={s.createdAt} />
                    </td>
                    <td className="small">
                      <Time iso={s.lastSeenAt} />
                    </td>
                    <td className="small mono">{s.ip ?? '–'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
      {editing && <EditUser user={editing} self={editing.username === me?.actor} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void reload(); }} />}
      {adding && <AddUser onClose={() => setAdding(false)} onSaved={() => { setAdding(false); void reload(); }} />}
      {removing && (
        <Modal
          title={`Remove ${removing.name ?? removing.username}?`}
          onClose={() => setRemoving(null)}
          foot={
            <>
              <button type="button" className="btn" onClick={() => setRemoving(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger solid"
                onClick={async () => {
                  try {
                    await del(`/users/${encodeURIComponent(removing.username)}`);
                    toast('Removed');
                    setRemoving(null);
                    void reload();
                  } catch (e) {
                    toast(errorText(e), 'error');
                  }
                }}
              >
                Remove
              </button>
            </>
          }
        >
          <p className="small">Their sessions end and the role set here is forgotten. If their directory groups still give access, they can sign in again; to stop that, turn their access off instead.</p>
        </Modal>
      )}
    </div>
  );
}

function EditUser({ user, self, onClose, onSaved }: { user: PulseUser; self: boolean; onClose: () => void; onSaved: () => void }) {
  const [role, setRole] = useState<Role | ''>(user.roleOverride ?? '');
  const [disabled, setDisabled] = useState(user.disabled);
  const [email, setEmail] = useState(user.email ?? '');
  const [name, setName] = useState(user.name ?? '');
  const [note, setNote] = useState(user.note ?? '');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Drawer
      title={user.name ?? user.username}
      sub={`${user.username} · ${user.source} · joined ${localStamp(user.createdAt).slice(0,10)}`}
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
              setErr(null);
              try {
                await patch(`/users/${encodeURIComponent(user.username)}`, { roleOverride: role || null, disabled, email: email.trim() || null, name: name.trim() || null, note: note.trim() || null });
                onSaved();
              } catch (e) {
                setErr(errorText(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            Save
          </button>
        </>
      }
    >
      <div className="stack">
        {err && <Alert tone="down">{err}</Alert>}
        <div className="field">
          <span className="field-label">Role</span>
          <div className="stack-sm">
            <label className="row small" style={{ gap: 8 }}>
              <input type="radio" name="role" checked={role === ''} disabled={self} onChange={() => setRole('')} />
              From directory groups {user.directoryRole ? `(currently ${ROLE_NAME[user.directoryRole]})` : '(no matching group)'}
            </label>
            {ROLES.map((r) => (
              <label key={r} className="row small" style={{ gap: 8, alignItems: 'flex-start' }}>
                <input type="radio" name="role" checked={role === r} disabled={self && r !== 'admin'} onChange={() => setRole(r)} />
                <span>
                  <strong>{ROLE_NAME[r]}</strong>
                  <span className="muted"> – {ROLE_HELP[r]}</span>
                </span>
              </label>
            ))}
          </div>
        </div>
        <Switch checked={!disabled} onChange={(v) => setDisabled(!v)} label={disabled ? 'Access is off: this person cannot sign in' : 'Access is on'} disabled={self} />
        <Field label="Display name">{(id) => <input id={id} className="input" value={name} onChange={(e) => setName(e.target.value)} />}</Field>
        <Field label="Email address" hint="Filled in from the directory at sign-in; used to tell people about their own changes.">
          {(id) => <input id={id} className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />}
        </Field>
        <Field label="Note" hint="For administrators, e.g. why the role was changed.">
          {(id) => <textarea id={id} className="input" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />}
        </Field>
        <p className="xs muted">
          Last sign-in {user.lastLoginAt ? localStamp(user.lastLoginAt) : 'never'} · {user.loginCount} sign-ins · member of {user.groupCount} directory groups
        </p>
      </div>
    </Drawer>
  );
}

function AddUser({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [username, setUsername] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [err, setErr] = useState<string | null>(null);
  return (
    <Drawer
      title="Add person"
      sub="Gives someone a role before their first sign-in. They still sign in with their directory password."
      onClose={onClose}
      foot={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={async () => {
              try {
                await post('/users', { username, role, email: email || null, name: name || null, note: note || null });
                onSaved();
              } catch (e) {
                setErr(errorText(e));
              }
            }}
          >
            Add
          </button>
        </>
      }
    >
      <div className="stack">
        {err && <Alert tone="down">{err}</Alert>}
        <Field label="Directory user ID" hint="The same ID the person signs in with, without the domain.">
          {(id) => <input id={id} className="input mono" value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} />}
        </Field>
        <div className="field">
          <span className="field-label">Role</span>
          <div className="seg">
            {ROLES.map((r) => (
              <button key={r} type="button" aria-pressed={role === r} onClick={() => setRole(r)}>
                {ROLE_NAME[r]}
              </button>
            ))}
          </div>
          <span className="hint">{ROLE_HELP[role]}</span>
        </div>
        <Field label="Display name">{(id) => <input id={id} className="input" value={name} onChange={(e) => setName(e.target.value)} />}</Field>
        <Field label="Email address">{(id) => <input id={id} className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />}</Field>
        <Field label="Note">{(id) => <input id={id} className="input" value={note} onChange={(e) => setNote(e.target.value)} />}</Field>
      </div>
    </Drawer>
  );
}

// ------------------------------------------------------------------ email delivery settings

const TRANSPORT_LABEL: Record<string, { name: string; desc: string }> = {
  api: { name: 'Mail service API', desc: 'HTTP call to the corporate notification / mail service.' },
  smtp: { name: 'SMTP relay', desc: 'Direct connection to the mail relay.' },
  capture: { name: 'Save to disk (local demo)', desc: 'Writes each message to data/mail. Never used in production.' },
};

export function MailDelivery({ me }: { me: Me | null }) {
  const { data, error, reload } = usePoll<MailStatus>('/mail/settings', 0);
  const [draft, setDraft] = useState<MailConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [testTo, setTestTo] = useState('');
  const [results, setResults] = useState<{ title: string; lines: { ok: boolean; name: string; text: string }[] } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();
  const admin = canAdmin(me);
  useEffect(() => {
    if (data && !draft) setDraft(structuredClone(data.config));
  }, [data, draft]);
  if (error) return <Alert tone={error.status === 403 ? 'info' : 'down'}>{error.status === 403 ? 'Email delivery settings are visible to editors and administrators.' : error.message}</Alert>;
  if (!data || !draft) return <Skeleton />;
  const dirty = JSON.stringify(draft) !== JSON.stringify(data.config);
  const set = (p: Partial<MailConfig>) => setDraft({ ...draft, ...p });
  const setApi = (p: Partial<MailConfig['api']>) => setDraft({ ...draft, api: { ...draft.api, ...p } });
  const setSmtp = (p: Partial<MailConfig['smtp']>) => setDraft({ ...draft, smtp: { ...draft.smtp, ...p } });
  const available = (['api', 'smtp', 'capture'] as const).filter((t) => t !== 'capture' || data.allowCapture);
  const order = draft.transports;
  const move = (t: string, d: -1 | 1) => {
    const i = order.indexOf(t as never);
    const j = i + d;
    if (j < 0 || j >= order.length) return;
    const next = [...order];
    [next[i], next[j]] = [next[j], next[i]];
    set({ transports: next });
  };
  const toggle = (t: 'api' | 'smtp' | 'capture', on: boolean) => set({ transports: on ? [...order, t] : order.filter((x) => x !== t) });

  async function save() {
    setSaving(true);
    setErr(null);
    try {
      const r = await put<MailStatus & { applied: string[] }>('/mail/settings', { config: draft, ifVersion: data!.version });
      toast('Email settings saved and applied');
      setDraft(structuredClone(r.config));
      void reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="stack" style={{ maxWidth: 980 }}>
      <Card
        title="How alert emails are sent"
        desc={data.version ? `Version ${data.version}, changed ${localStamp(data.updatedAt)} by ${data.updatedBy}` : 'Using the values from the environment (no changes saved here yet)'}
        actions={
          admin && data.version > 0 ? (
            <button
              type="button"
              className="btn btn-sm"
              onClick={async () => {
                if (!confirm('Go back to the values from the environment? The settings saved here are removed.')) return;
                try {
                  const r = await post<MailStatus>('/mail/settings/reset');
                  setDraft(structuredClone(r.config));
                  void reload();
                  toast('Back to environment values');
                } catch (e) {
                  toast(errorText(e), 'error');
                }
              }}
            >
              <RotateCcw size={13} /> Use environment values
            </button>
          ) : undefined
        }
      >
        <div className="stack">
          {data.problems.length > 0 && !dirty && (
            <Alert tone="warn" title="Delivery is not fully configured">
              <ul>
                {data.problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </Alert>
          )}
          {err && <Alert tone="down">{err}</Alert>}
          <div>
            <div className="field-label" style={{ marginBottom: 6 }}>
              Ways of sending, in order
            </div>
            <p className="xs muted" style={{ margin: '0 0 8px' }}>
              Each alert is tried with the first one; if it is not accepted, the next one is tried.
            </p>
            <div className="transport-list">
              {[...order, ...available.filter((t) => !order.includes(t))].map((t) => {
                const on = order.includes(t);
                const i = order.indexOf(t);
                return (
                  <div key={t} className={`transport ${on ? '' : 'off'}`}>
                    <span className="order">{on ? i + 1 : '–'}</span>
                    <div style={{ flex: 1 }}>
                      <strong className="small">{TRANSPORT_LABEL[t]?.name ?? t}</strong>
                      <div className="xs muted">{TRANSPORT_LABEL[t]?.desc}</div>
                    </div>
                    {data.active.includes(t) && <span className="badge ok">active</span>}
                    {admin && on && (
                      <>
                        <button type="button" className="btn btn-ghost btn-icon btn-sm" disabled={i === 0} onClick={() => move(t, -1)} aria-label="Move up">
                          <ArrowUp size={14} />
                        </button>
                        <button type="button" className="btn btn-ghost btn-icon btn-sm" disabled={i === order.length - 1} onClick={() => move(t, 1)} aria-label="Move down">
                          <ArrowDown size={14} />
                        </button>
                      </>
                    )}
                    {admin && <Switch checked={on} onChange={(v) => toggle(t, v)} label={on ? 'On' : 'Off'} />}
                  </div>
                );
              })}
            </div>
          </div>
          <Switch checked={draft.dryRun} onChange={(v) => set({ dryRun: v })} disabled={!admin} label={draft.dryRun ? 'Dry run: messages are recorded but not sent' : 'Messages are sent'} />
          <div className="form-grid">
            <Field label="Sender address" hint="The From address of every alert.">
              {(id) => <input id={id} className="input" value={draft.fromAddress} disabled={!admin} onChange={(e) => set({ fromAddress: e.target.value.trim() })} />}
            </Field>
            <Field label="Sender name">{(id) => <input id={id} className="input" value={draft.fromName} disabled={!admin} onChange={(e) => set({ fromName: e.target.value })} />}</Field>
          </div>
        </div>
      </Card>

      {order.includes('api') && (
        <Card title="Mail service API" desc="The service receives the sender, recipients, subject and an HTML body, and sends the email.">
          <div className="form-grid">
            <Field label="Service URL" hint="Base address, e.g. https://notification.apps.example.internal" full>
              {(id) => <input id={id} className="input mono" value={draft.api.url} disabled={!admin} onChange={(e) => setApi({ url: e.target.value.trim() })} />}
            </Field>
            <Field label="Send path" hint="Added to the URL. The notification service uses /send-mail/v3.">
              {(id) => <input id={id} className="input mono" value={draft.api.path} disabled={!admin} onChange={(e) => setApi({ path: e.target.value.trim() })} />}
            </Field>
            <div className="field">
              <span className="field-label">Message format</span>
              <div className="seg">
                <button type="button" aria-pressed={draft.api.format === 'notification'} disabled={!admin} onClick={() => setApi({ format: 'notification' })}>
                  Notification service
                </button>
                <button type="button" aria-pressed={draft.api.format === 'json'} disabled={!admin} onClick={() => setApi({ format: 'json' })}>
                  Plain JSON
                </button>
              </div>
              <span className="hint">{draft.api.format === 'notification' ? 'sender, receiver (a;b), cc, bcc, subject, emailMessage (HTML), greeting, isHtml' : '{ to, subject, text, idempotencyKey }'}</span>
            </div>
            <div className="field">
              <span className="field-label">Sign-in to the service</span>
              <div className="seg">
                {(['basic', 'bearer', 'none'] as const).map((a) => (
                  <button key={a} type="button" aria-pressed={draft.api.authType === a} disabled={!admin} onClick={() => setApi({ authType: a })}>
                    {a === 'basic' ? 'User and password' : a === 'bearer' ? 'Token' : 'None'}
                  </button>
                ))}
              </div>
            </div>
            {draft.api.format === 'notification' && (
              <Field label="Greeting" hint="Shown at the top of the message by the service.">
                {(id) => <input id={id} className="input" value={draft.api.greeting} disabled={!admin} onChange={(e) => setApi({ greeting: e.target.value })} />}
              </Field>
            )}
            <div className="field full">
              <span className="field-label">Credentials</span>
              <div className="stack-sm">
                <Secret ok={data.secrets.apiUser} name={data.secrets.names.apiUser} label={draft.api.authType === 'bearer' ? 'Token' : 'User'} />
                {draft.api.authType === 'basic' && <Secret ok={data.secrets.apiPassword} name={data.secrets.names.apiPassword} label="Password" />}
              </div>
              <span className="hint">Credentials are never typed into Pulse. They come from these environment variables or mounted secret files.</span>
            </div>
          </div>
        </Card>
      )}

      {order.includes('smtp') && (
        <Card title="SMTP relay">
          <div className="form-grid">
            <Field label="Host">{(id) => <input id={id} className="input mono" value={draft.smtp.host} disabled={!admin} onChange={(e) => setSmtp({ host: e.target.value.trim() })} />}</Field>
            <Field label="Port">{(id) => <input id={id} className="input mono" type="number" min={1} max={65535} value={draft.smtp.port} disabled={!admin} onChange={(e) => setSmtp({ port: Number(e.target.value) })} />}</Field>
            <Switch checked={draft.smtp.secure} onChange={(v) => setSmtp({ secure: v, port: v && draft.smtp.port === 587 ? 465 : !v && draft.smtp.port === 465 ? 587 : draft.smtp.port })} disabled={!admin} label="TLS from the start (port 465)" />
            <Switch checked={draft.smtp.requireTls} onChange={(v) => setSmtp({ requireTls: v })} disabled={!admin} label="Require STARTTLS" />
            <div className="field full">
              <span className="field-label">Credentials</span>
              <div className="stack-sm">
                <Secret ok={data.secrets.smtpUser} name={data.secrets.names.smtpUser} label="User" optional />
                <Secret ok={data.secrets.smtpPassword} name={data.secrets.names.smtpPassword} label="Password" optional />
              </div>
            </div>
          </div>
        </Card>
      )}

      <AlertEditor key={data.version} templates={draft.templates} change={templates=>set({templates})} admin={admin} />
      {admin && (
        <div className="row" style={{ position: 'sticky', bottom: 12, zIndex: 3 }}>
          <button type="button" className="btn btn-primary" disabled={!dirty || saving} onClick={save}>
            <ShieldCheck size={15} /> {saving ? 'Saving…' : 'Save and apply'}
          </button>
          {dirty && (
            <button type="button" className="btn" onClick={() => setDraft(structuredClone(data.config))}>
              Discard changes
            </button>
          )}
          {dirty && <span className="small muted">Unsaved changes. Alerts keep using the saved settings until you save.</span>}
        </div>
      )}

      {admin && (
        <Card title="Check delivery" desc="Uses the saved settings. Limited to five checks a minute.">
          <div className="stack">
            <div className="row-wrap">
              <button
                type="button"
                className="btn"
                disabled={!!busy || dirty}
                onClick={async () => {
                  setBusy('verify');
                  try {
                    const r = await post<{ results: { transport: string; ok: boolean; message: string }[] }>('/mail/verify');
                    setResults({ title: 'Connection check (nothing sent)', lines: r.results.map((x) => ({ ok: x.ok, name: TRANSPORT_LABEL[x.transport]?.name ?? x.transport, text: x.message })) });
                  } catch (e) {
                    toast(errorText(e), 'error');
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                <KeyRound size={14} /> {busy === 'verify' ? 'Checking…' : 'Check connection'}
              </button>
              <span className="spacer" />
              <input className="input" style={{ width: 300 }} placeholder="you@example.com; colleague@example.com" value={testTo} onChange={(e) => setTestTo(e.target.value)} aria-label="Test recipients" />
              <button
                type="button"
                className="btn btn-primary"
                disabled={!!busy || dirty || !testTo.trim()}
                onClick={async () => {
                  setBusy('test');
                  try {
                    const r = await post<{ accepted: boolean; attempts: { transport: string; accepted: boolean; detail: string }[] }>('/mail/test', { to: testTo });
                    setResults({ title: r.accepted ? 'Test message accepted' : 'Test message was not accepted', lines: r.attempts.map((x) => ({ ok: x.accepted, name: TRANSPORT_LABEL[x.transport]?.name ?? x.transport, text: x.detail })) });
                  } catch (e) {
                    toast(errorText(e), 'error');
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                <Send size={14} /> {busy === 'test' ? 'Sending…' : 'Send test message'}
              </button>
            </div>
            {dirty && <p className="xs muted">Save your changes first; checks use the saved settings.</p>}
            {results && (
              <div className="evidence">
                <strong className="small">{results.title}</strong>
                <div>
                  {results.lines.map((l, i) => (
                    <div key={i} className="result-line">
                      {l.ok ? <CheckCircle2 size={15} color="var(--ok)" /> : <XCircle size={15} color="var(--down)" />}
                      <strong>{l.name}</strong>
                      <span className="muted">{l.text}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </Card>
      )}
    </div>
  );
}

function Secret({ ok, name, label, optional }: { ok: boolean; name: string; label: string; optional?: boolean }) {
  return (
    <div className="secret-row">
      {ok ? <CheckCircle2 size={14} color="var(--ok)" /> : optional ? <CircleSlash size={14} color="var(--text-3)" /> : <XCircle size={14} color="var(--down)" />}
      <span>{label}</span>
      <span className="mono">{name}</span>
      <span className="muted">{ok ? 'set' : optional ? 'not set (optional)' : 'not set'}</span>
    </div>
  );
}
