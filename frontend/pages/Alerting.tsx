import { useState, type ReactNode } from 'react';
import { BellOff, GitBranch, Mail, Pencil, Plus, ShieldAlert, Trash2, Wrench } from 'lucide-react';
import { ApiError, canAdmin, canOperate, del, errorText, post, put, usePoll, type Issue, type Me } from '../services/api';
import { localStamp } from '../format';
import type { CheckView, Entity, Meta } from '../types';
import { Alert, Card, ChipsInput, Drawer, Empty, Field, Imp, PageHeader, ReasonDialog, Segmented, Skeleton, Switch, Tabs, Time, go, useToast } from '../components';

type Json = Record<string, unknown>;

/** Save or delete a configuration entity, surfacing validation issues. */
export function useEntityWriter(kind: string, reload: () => void) {
  const toast = useToast();
  const [issues, setIssues] = useState<Issue[]>([]);
  const [error, setError] = useState<string | null>(null);
  const save = async (id: string, body: Json, ifVersion?: number, note?: string) => {
    setIssues([]);
    setError(null);
    try {
      await put(`/config/${kind}/${encodeURIComponent(id)}`, { body, ifVersion, note });
      toast('Saved. The change is live.');
      reload();
      return true;
    } catch (e) {
      if (e instanceof ApiError) setIssues(e.issues);
      setError(e instanceof ApiError && e.status === 409 ? `${e.message}. Reload to see the latest version.` : errorText(e));
      return false;
    }
  };
  const remove = async (id: string, note: string) => {
    await del(`/config/${kind}/${encodeURIComponent(id)}?note=${encodeURIComponent(note)}`);
    toast('Deleted');
    reload();
  };
  const reset = () => {
    setIssues([]);
    setError(null);
  };
  const banner = error ? (
    <Alert tone="down" title={error}>
      {issues.filter((i) => i.severity === 'error').length > 0 && (
        <ul>
          {issues
            .filter((i) => i.severity === 'error')
            .map((i, n) => (
              <li key={n}>
                <span className="mono xs">{i.path}</span> – {i.message}
              </li>
            ))}
        </ul>
      )}
    </Alert>
  ) : null;
  return { save, remove, banner, reset };
}

type Tab = 'policies' | 'routing' | 'contacts' | 'silences';

export function Alerting({ me, tab }: { me: Me | null; tab?: string }) {
  const current = (['policies', 'routing', 'contacts', 'silences'].includes(tab ?? '') ? tab : 'policies') as Tab;
  return (
    <div>
      <PageHeader title="Alerting" sub="Decide when an incident opens, how often people are reminded, who is emailed for which APIs, and when alerts are muted." />
      <Tabs
        value={current}
        onChange={(t) => go(`/alerting/${t}`)}
        items={[
          { id: 'policies', label: <><ShieldAlert size={15} /> Policies by importance</> },
          { id: 'routing', label: <><GitBranch size={15} /> Routing rules</> },
          { id: 'contacts', label: <><Mail size={15} /> Contact points</> },
          { id: 'silences', label: <><BellOff size={15} /> Silences and maintenance</> },
        ]}
      />
      {current === 'policies' && <Policies me={me} />}
      {current === 'routing' && <RoutingRules me={me} />}
      {current === 'contacts' && <Contacts me={me} />}
      {current === 'silences' && <Silences me={me} />}
    </div>
  );
}

// ------------------------------------------------------------------ policies

const POLICY_FIELDS: { key: string; label: string; hint: string; numeric?: boolean }[] = [
  { key: 'interval', label: 'Check every', hint: 'e.g. 30s, 5m' },
  { key: 'failuresToOpen', label: 'Failures before an incident opens', hint: 'Consecutive failed checks', numeric: true },
  { key: 'slowToDegrade', label: 'Slow checks before degraded', hint: 'Consecutive slow answers', numeric: true },
  { key: 'successesToResolve', label: 'Successes to resolve', hint: 'Consecutive passing checks', numeric: true },
  { key: 'repeat', label: 'Remind every', hint: 'A duration, "digest" (daily summary) or "never"' },
  { key: 'escalateAfter', label: 'Escalate after', hint: 'A duration or "never"' },
];

function Policies({ me }: { me: Me | null }) {
  const meta = usePoll<Meta>('/meta', 0).data;
  const { data, reload } = usePoll<{ items: Entity[] }>('/config/policy', 0);
  const checks = usePoll<{ items: CheckView[] }>('/checks', 60_000).data?.items ?? [];
  if (!data || !meta) return <Skeleton rows={6} />;
  return (
    <div className="stack">
      <Alert tone="info">
        Policies apply to every monitor of that importance unless the monitor overrides a value. Changes take effect immediately; open incidents keep their current reminder schedule until the next reminder.
      </Alert>
      <div className="grid grid-2">
        {meta.importance.map((imp) => (
          <PolicyCard key={imp} imp={imp} entity={data.items.find((e) => e.id === imp)} defaults={meta.defaultPolicies[imp] ?? {}} count={checks.filter((c) => c.importance === imp).length} me={me} reload={reload} />
        ))}
      </div>
    </div>
  );
}

function PolicyCard({ imp, entity, defaults, count, me, reload }: { imp: string; entity?: Entity; defaults: Json; count: number; me: Me | null; reload: () => void }) {
  const effective = { ...defaults, ...(entity?.body ?? {}) } as Json;
  const [edit, setEdit] = useState<Json | null>(null);
  const w = useEntityWriter('policy', reload);
  const summary = (k: string) => String(effective[k] ?? '—');
  return (
    <Card
      title={<Imp value={imp} />}
      desc={`${count} monitor${count === 1 ? '' : 's'}${entity ? ` · v${entity.version}, updated by ${entity.updatedBy}` : ''}`}
      actions={
        canAdmin(me) &&
        !edit && (
          <button type="button" className="btn btn-sm" onClick={() => setEdit({ ...effective })}>
            <Pencil size={13} /> Edit
          </button>
        )
      }
    >
      {edit ? (
        <div className="stack">
          {w.banner}
          <div className="form-grid">
            {POLICY_FIELDS.map((f) => (
              <Field key={f.key} label={f.label} hint={f.hint}>
                {(id) => <input id={id} className="input" type={f.numeric ? 'number' : 'text'} value={String(edit[f.key] ?? '')} onChange={(e) => setEdit({ ...edit, [f.key]: f.numeric ? Number(e.target.value) : e.target.value.trim() })} />}
              </Field>
            ))}
          </div>
          <div className="row">
            <button type="button" className="btn btn-primary btn-sm" onClick={async () => (await w.save(imp, edit, entity?.version)) && setEdit(null)}>
              Save policy
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                w.reset();
                setEdit(null);
              }}
            >
              Cancel
            </button>
            <span className="spacer" />
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEdit({ ...defaults })}>
              Restore defaults
            </button>
          </div>
        </div>
      ) : (
        <dl className="facts">
          <dt>Check every</dt>
          <dd>{summary('interval')}</dd>
          <dt>Opens after</dt>
          <dd>{summary('failuresToOpen')} failures</dd>
          <dt>Degraded after</dt>
          <dd>{summary('slowToDegrade')} slow answers</dd>
          <dt>Resolves after</dt>
          <dd>{summary('successesToResolve')} successes</dd>
          <dt>Reminders</dt>
          <dd>{effective.repeat === 'digest' ? 'Daily digest only' : effective.repeat === 'never' ? 'None' : `Every ${summary('repeat')} until acknowledged`}</dd>
          <dt>Escalation</dt>
          <dd>{effective.escalateAfter === 'never' ? 'Never' : `After ${summary('escalateAfter')}`}</dd>
        </dl>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ routing rules

interface RuleBody {
  name: string;
  description?: string;
  enabled: boolean;
  order: number;
  match: { importance?: string[]; scope?: string[]; services?: string[]; clusters?: string[]; tags?: string[] };
  notify: string[];
  escalateTo: string[];
}

function matchText(m: RuleBody['match']): string {
  const parts: string[] = [];
  if (m.importance?.length) parts.push(`importance ${m.importance.join(' or ')}`);
  if (m.scope?.length) parts.push(`${m.scope.join(' or ')} APIs`);
  if (m.services?.length) parts.push(`service ${m.services.join(', ')}`);
  if (m.clusters?.length) parts.push(`cluster ${m.clusters.join(', ')}`);
  if (m.tags?.length) parts.push(`tag ${m.tags.join(', ')}`);
  return parts.length ? parts.join(' and ') : 'every monitor';
}

function RoutingRules({ me }: { me: Me | null }) {
  const { data, reload } = usePoll<{ items: Entity<RuleBody>[] }>('/config/route', 0);
  const contacts = usePoll<{ items: Entity[] }>('/config/contact', 0).data?.items ?? [];
  const checksPoll = usePoll<{ items: CheckView[] }>('/checks', 60_000);
  const checks = checksPoll.data?.items ?? [];
  const [editing, setEditing] = useState<{ id: string; body: RuleBody; version?: number } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const w = useEntityWriter('route', () => {
    void reload();
    void checksPoll.reload();
  });
  if (!data) return <Skeleton rows={5} />;
  const rules = [...data.items].sort((a, b) => a.body.order - b.body.order || a.id.localeCompare(b.id));
  const matched = (id: string) => checks.filter((c) => c.routingRules.includes(id)).length;

  return (
    <div className="stack">
      <div className="row">
        <p className="small muted" style={{ maxWidth: 760 }}>
          Every monitor emails its contact point and owner team. Routing rules add more recipients and escalation targets for monitors that match, for example every critical external API also goes to the service desk. All matching rules apply.
        </p>
        <span className="spacer" />
        {canAdmin(me) && (
          <button type="button" className="btn btn-primary" onClick={() => setEditing({ id: '', body: { name: '', enabled: true, order: 100, match: {}, notify: [], escalateTo: [] } })}>
            <Plus size={15} /> New rule
          </button>
        )}
      </div>
      <div className="card">
        {rules.length === 0 ? (
          <Empty icon={<GitBranch size={20} />} title="No routing rules">
            Monitors email their contact point and owner only.
          </Empty>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Rule</th>
                  <th>When the monitor matches</th>
                  <th>Also email</th>
                  <th>Escalate to</th>
                  <th>Matches</th>
                  <th className="right">Enabled</th>
                </tr>
              </thead>
              <tbody>
                {rules.map((r) => (
                  <tr key={r.id}>
                    <td className="num">{r.body.order}</td>
                    <td>
                      <div className="cell-title">{r.body.name}</div>
                      <div className="cell-sub mono">{r.id}</div>
                    </td>
                    <td className="small">{matchText(r.body.match ?? {})}</td>
                    <td className="small">{r.body.notify?.join(', ') || '—'}</td>
                    <td className="small">{r.body.escalateTo?.join(', ') || '—'}</td>
                    <td className="num">{matched(r.id)}</td>
                    <td className="right nowrap">
                      <span className="row" style={{ justifyContent: 'flex-end' }}>
                        <Switch checked={r.body.enabled !== false} label="Rule enabled" disabled={!canAdmin(me)} onChange={(v) => void w.save(r.id, { ...r.body, enabled: v }, r.version, v ? 'rule enabled' : 'rule disabled')} />
                        {canAdmin(me) && (
                          <>
                            <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label={`Edit ${r.body.name}`} onClick={() => setEditing({ id: r.id, body: structuredClone(r.body), version: r.version })}>
                              <Pencil size={14} />
                            </button>
                            <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label={`Delete ${r.body.name}`} onClick={() => setDeleting(r.id)}>
                              <Trash2 size={14} />
                            </button>
                          </>
                        )}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {!editing && w.banner}
      {editing && <RuleEditor initial={editing} contacts={contacts} writer={w} onClose={() => setEditing(null)} />}
      {deleting && (
        <ReasonDialog title={`Delete rule ${deleting}?`} label="Reason" confirm="Delete rule" danger onClose={() => setDeleting(null)} onSubmit={(note) => w.remove(deleting, note)}>
          <Alert tone="warn">Monitors that matched this rule stop emailing its extra recipients immediately.</Alert>
        </ReasonDialog>
      )}
    </div>
  );
}

function MultiCheck({ options, value, onChange }: { options: { id: string; label: ReactNode }[]; value: string[]; onChange: (v: string[]) => void }) {
  return (
    <div className="row-wrap" style={{ gap: 14 }}>
      {options.map((o) => (
        <label key={o.id} className="check">
          <input type="checkbox" checked={value.includes(o.id)} onChange={(e) => onChange(e.target.checked ? [...value, o.id] : value.filter((x) => x !== o.id))} />
          {o.label}
        </label>
      ))}
      {!options.length && <span className="small muted">None defined yet.</span>}
    </div>
  );
}

function RuleEditor({ initial, contacts, writer, onClose }: { initial: { id: string; body: RuleBody; version?: number }; contacts: Entity[]; writer: ReturnType<typeof useEntityWriter>; onClose: () => void }) {
  const [id, setId] = useState(initial.id);
  const [b, setB] = useState<RuleBody>({ ...initial.body, match: { ...initial.body.match } });
  const m = b.match;
  const setM = (patch: Partial<RuleBody['match']>) => setB({ ...b, match: { ...m, ...patch } });
  const contactOpts = contacts.map((c) => ({ id: c.id, label: c.id }));
  const clean = (): Json => {
    const match = Object.fromEntries(Object.entries(m).filter(([, v]) => Array.isArray(v) && v.length));
    return { ...b, description: b.description?.trim() || undefined, match };
  };
  return (
    <Drawer
      title={initial.id ? `Edit rule ${b.name}` : 'New routing rule'}
      sub="Recipients are added to those of each matching monitor"
      onClose={() => {
        writer.reset();
        onClose();
      }}
      foot={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={!id || !b.name} onClick={async () => (await writer.save(id, clean(), initial.version)) && onClose()}>
            Save rule
          </button>
        </>
      }
    >
      <div className="stack">
        {writer.banner}
        <div className="form-grid">
          <Field label="Name">{(fid) => <input id={fid} className="input" value={b.name} onChange={(e) => setB({ ...b, name: e.target.value })} placeholder="Critical external APIs" />}</Field>
          <Field label="Rule id" hint={initial.id ? 'Cannot change' : 'Lowercase, e.g. critical-external'}>
            {(fid) => <input id={fid} className="input mono" value={id} disabled={!!initial.id} onChange={(e) => setId(e.target.value.toLowerCase())} />}
          </Field>
          <Field label="Description" full>
            {(fid) => <input id={fid} className="input" value={b.description ?? ''} onChange={(e) => setB({ ...b, description: e.target.value })} />}
          </Field>
          <Field label="Order" hint="Lower numbers are listed first">
            {(fid) => <input id={fid} type="number" className="input" value={b.order} onChange={(e) => setB({ ...b, order: Number(e.target.value) })} />}
          </Field>
          <div className="field">
            <span className="field-label">Enabled</span>
            <Switch checked={b.enabled} label="Rule enabled" onChange={(v) => setB({ ...b, enabled: v })} />
          </div>
        </div>
        <h3>Match monitors where…</h3>
        <p className="small muted">Leave a condition empty to match anything. All conditions must hold.</p>
        <div className="field">
          <span className="field-label">Importance is one of</span>
          <MultiCheck options={['critical', 'high', 'medium', 'low'].map((i) => ({ id: i, label: <Imp value={i} /> }))} value={m.importance ?? []} onChange={(v) => setM({ importance: v })} />
        </div>
        <div className="field">
          <span className="field-label">Scope is</span>
          <MultiCheck options={[{ id: 'internal', label: 'Internal' }, { id: 'external', label: 'External' }]} value={m.scope ?? []} onChange={(v) => setM({ scope: v })} />
        </div>
        <Field label="Service is one of">{(fid) => <ChipsInput id={fid} value={m.services ?? []} onChange={(v) => setM({ services: v })} />}</Field>
        <Field label="Cluster is one of">{(fid) => <ChipsInput id={fid} value={m.clusters ?? []} onChange={(v) => setM({ clusters: v })} />}</Field>
        <Field label="Has any of these tags">{(fid) => <ChipsInput id={fid} value={m.tags ?? []} onChange={(v) => setM({ tags: v })} />}</Field>
        <h3>Then</h3>
        <div className="field">
          <span className="field-label">Also email these contact points when an incident opens</span>
          <MultiCheck options={contactOpts} value={b.notify} onChange={(v) => setB({ ...b, notify: v })} />
        </div>
        <div className="field">
          <span className="field-label">Escalate to these contact points (after the policy's escalation time)</span>
          <MultiCheck options={contactOpts} value={b.escalateTo} onChange={(v) => setB({ ...b, escalateTo: v })} />
        </div>
      </div>
    </Drawer>
  );
}

// ------------------------------------------------------------------ contact points

interface ContactBody {
  to?: string[];
  toEnv?: string;
  escalateTo?: string;
  description?: string;
}

function Contacts({ me }: { me: Me | null }) {
  const { data, reload } = usePoll<{ items: Entity<ContactBody>[] }>('/config/contact', 0);
  const checks = usePoll<{ items: CheckView[] }>('/checks', 60_000).data?.items ?? [];
  const rules = usePoll<{ items: Entity<RuleBody>[] }>('/config/route', 0).data?.items ?? [];
  const [editing, setEditing] = useState<{ id: string; body: ContactBody; version?: number } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const w = useEntityWriter('contact', reload);
  if (!data) return <Skeleton rows={5} />;
  const usedBy = (id: string) => checks.filter((c) => c.notifyGroup === id).length + rules.filter((r) => r.body.notify?.includes(id) || r.body.escalateTo?.includes(id)).length + data.items.filter((c) => c.body.escalateTo === id).length;

  return (
    <div className="stack">
      <div className="row">
        <p className="small muted" style={{ maxWidth: 760 }}>
          A contact point is a named list of email addresses, such as an on-call mailbox. Monitors and routing rules refer to contact points, so a change of address is made once here.
        </p>
        <span className="spacer" />
        {canAdmin(me) && (
          <button type="button" className="btn btn-primary" onClick={() => setEditing({ id: '', body: { to: [] } })}>
            <Plus size={15} /> New contact point
          </button>
        )}
      </div>
      <div className="card">
        {data.items.length === 0 ? (
          <Empty icon={<Mail size={20} />} title="No contact points" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Contact point</th>
                  <th>Email addresses</th>
                  <th>Escalates to</th>
                  <th>Used by</th>
                  <th>Updated</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {data.items.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <div className="cell-title mono">{c.id}</div>
                      <div className="cell-sub">{c.body.description ?? ''}</div>
                    </td>
                    <td className="small">
                      {c.body.to?.length ? (c.body.to.every((t) => t === 'hidden') ? `${c.body.to.length} address${c.body.to.length > 1 ? 'es' : ''}` : c.body.to.join(', ')) : null}
                      {c.body.toEnv && <div className="cell-sub mono">from {c.body.toEnv}</div>}
                    </td>
                    <td className="small">{c.body.escalateTo ?? '—'}</td>
                    <td className="num">{usedBy(c.id)}</td>
                    <td className="small">
                      <Time iso={c.updatedAt} />
                      <div className="cell-sub">{c.updatedBy}</div>
                    </td>
                    <td className="right nowrap">
                      {canAdmin(me) && (
                        <>
                          <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label={`Edit ${c.id}`} onClick={() => setEditing({ id: c.id, body: structuredClone(c.body), version: c.version })}>
                            <Pencil size={14} />
                          </button>
                          <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label={`Delete ${c.id}`} onClick={() => setDeleting(c.id)}>
                            <Trash2 size={14} />
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {!editing && w.banner}
      {editing && (
        <ContactEditor
          initial={editing}
          others={data.items.map((c) => c.id).filter((x) => x !== editing.id)}
          writer={w}
          onClose={() => setEditing(null)}
        />
      )}
      {deleting && (
        <ReasonDialog title={`Delete contact point ${deleting}?`} label="Reason" confirm="Delete" danger onClose={() => setDeleting(null)} onSubmit={(note) => w.remove(deleting, note)}>
          <Alert tone="warn">A contact point still used by a monitor, rule or another contact point cannot be deleted; reassign those first.</Alert>
        </ReasonDialog>
      )}
    </div>
  );
}

function ContactEditor({ initial, others, writer, onClose }: { initial: { id: string; body: ContactBody; version?: number }; others: string[]; writer: ReturnType<typeof useEntityWriter>; onClose: () => void }) {
  const [id, setId] = useState(initial.id);
  const [b, setB] = useState<ContactBody>(initial.body);
  const clean = (): Json => {
    const out: Json = {};
    if (b.to?.length) out.to = b.to;
    if (b.toEnv?.trim()) out.toEnv = b.toEnv.trim();
    if (b.escalateTo) out.escalateTo = b.escalateTo;
    if (b.description?.trim()) out.description = b.description.trim();
    return out;
  };
  return (
    <Drawer
      title={initial.id ? `Edit ${initial.id}` : 'New contact point'}
      onClose={() => {
        writer.reset();
        onClose();
      }}
      foot={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={!id} onClick={async () => (await writer.save(id, clean(), initial.version)) && onClose()}>
            Save contact point
          </button>
        </>
      }
    >
      <div className="stack">
        {writer.banner}
        <Field label="Name" hint={initial.id ? 'Cannot change' : 'Lowercase, e.g. portal-oncall'}>
          {(fid) => <input id={fid} className="input mono" value={id} disabled={!!initial.id} onChange={(e) => setId(e.target.value.toLowerCase())} />}
        </Field>
        <Field label="Description">{(fid) => <input id={fid} className="input" value={b.description ?? ''} onChange={(e) => setB({ ...b, description: e.target.value })} placeholder="Portal on-call rotation" />}</Field>
        <Field label="Email addresses" hint="Press Enter after each address">
          {(fid) => <ChipsInput id={fid} value={b.to ?? []} onChange={(v) => setB({ ...b, to: v })} placeholder="oncall@example.com" />}
        </Field>
        <Field label="Or read addresses from an environment variable" hint="Comma-separated list, kept outside the database (optional)">
          {(fid) => <input id={fid} className="input mono" value={b.toEnv ?? ''} onChange={(e) => setB({ ...b, toEnv: e.target.value.toUpperCase() })} placeholder="ONCALL_EMAILS" />}
        </Field>
        <Field label="Escalate to" hint="Contacted when an incident is not acknowledged in time">
          {(fid) => (
            <select id={fid} className="select" value={b.escalateTo ?? ''} onChange={(e) => setB({ ...b, escalateTo: e.target.value || undefined })}>
              <option value="">No escalation</option>
              {others.map((o) => (
                <option key={o}>{o}</option>
              ))}
            </select>
          )}
        </Field>
      </div>
    </Drawer>
  );
}

// ------------------------------------------------------------------ silences and maintenance

interface Suppression {
  id: string;
  kind: 'silence' | 'maintenance';
  selector: { checkIds?: string[]; environment?: string; cluster?: string; service?: string; owner?: string };
  startsAt: string;
  endsAt: string;
  actor: string;
  reason: string;
  cancelledAt: string | null;
  cancelledBy: string | null;
}

function selectorText(s: Suppression['selector']) {
  const p: string[] = [];
  if (s.checkIds?.length) p.push(`${s.checkIds.length} monitor${s.checkIds.length > 1 ? 's' : ''}: ${s.checkIds.join(', ')}`);
  for (const k of ['environment', 'cluster', 'service', 'owner'] as const) if (s[k]) p.push(`${k} ${s[k]}`);
  return p.join(' · ');
}

function Silences({ me }: { me: Me | null }) {
  const [all, setAll] = useState(false);
  const { data, reload } = usePoll<{ items: Suppression[] }>(`/suppressions${all ? '?all=true' : ''}`, 30_000);
  const checks = usePoll<{ items: CheckView[] }>('/checks', 0).data?.items ?? [];
  const [creating, setCreating] = useState(false);
  const toast = useToast();
  if (!data) return <Skeleton rows={4} />;
  const now = Date.now();
  return (
    <div className="stack">
      <div className="row">
        <p className="small muted" style={{ maxWidth: 760 }}>
          A <strong>silence</strong> keeps checking but sends no emails. A <strong>maintenance window</strong> also excludes results from availability. Both end automatically (at most 7 days).
        </p>
        <span className="spacer" />
        <Segmented label="Show" value={all ? 'all' : 'active'} onChange={(v) => setAll(v === 'all')} items={[{ id: 'active', label: 'Active' }, { id: 'all', label: 'History' }]} />
        {canOperate(me) && (
          <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
            <Plus size={15} /> New silence
          </button>
        )}
      </div>
      <div className="card">
        {data.items.length === 0 ? (
          <Empty icon={<BellOff size={20} />} title="Nothing is muted" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Type</th>
                  <th>Applies to</th>
                  <th>From (local)</th>
                  <th>Until (local)</th>
                  <th>Created by</th>
                  <th>Reason</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {data.items.map((s) => {
                  const live = !s.cancelledAt && Date.parse(s.endsAt) > now;
                  return (
                    <tr key={s.id}>
                      <td>
                        <span className={`badge ${s.kind === 'maintenance' ? 'maint' : 'info'}`}>
                          {s.kind === 'maintenance' ? <Wrench size={12} /> : <BellOff size={12} />} {s.kind}
                        </span>
                        {s.cancelledAt && <div className="cell-sub">cancelled by {s.cancelledBy}</div>}
                      </td>
                      <td className="small" style={{ maxWidth: 320 }}>
                        {selectorText(s.selector)}
                      </td>
                      <td className="nowrap small">{localStamp(s.startsAt)}</td>
                      <td className="nowrap small">{localStamp(s.endsAt)}</td>
                      <td className="small">{s.actor}</td>
                      <td className="small">{s.reason}</td>
                      <td className="right">
                        {live && canOperate(me) && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={async () => {
                              try {
                                await del(`/suppressions/${s.id}`);
                                toast('Ended early');
                                reload();
                              } catch (e) {
                                toast(errorText(e), 'error');
                              }
                            }}
                          >
                            End now
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {creating && <SilenceEditor checks={checks} onClose={() => setCreating(false)} onDone={reload} />}
    </div>
  );
}

function SilenceEditor({ checks, onClose, onDone }: { checks: CheckView[]; onClose: () => void; onDone: () => void }) {
  const [kind, setKind] = useState<'silence' | 'maintenance'>('silence');
  const [by, setBy] = useState<'monitors' | 'cluster' | 'service' | 'owner'>('monitors');
  const [ids, setIds] = useState<string[]>([]);
  const [value, setValue] = useState('');
  const [minutes, setMinutes] = useState(60);
  const [startsAt, setStartsAt] = useState('');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const toast = useToast();
  const distinct = (k: 'cluster' | 'service' | 'owner') => [...new Set(checks.map((c) => c[k]))].sort();
  const submit = async () => {
    setErr(null);
    try {
      await post('/suppressions', {
        kind,
        selector: by === 'monitors' ? { checkIds: ids } : { [by]: value },
        durationMinutes: minutes,
        startsAt: startsAt ? new Date(startsAt).toISOString() : undefined,
        reason,
      });
      toast(kind === 'silence' ? 'Silence created' : 'Maintenance window scheduled');
      onDone();
      onClose();
    } catch (e) {
      setErr(errorText(e));
    }
  };
  return (
    <Drawer
      title="New silence or maintenance window"
      onClose={onClose}
      foot={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={reason.trim().length < 5 || (by === 'monitors' ? !ids.length : !value)} onClick={() => void submit()}>
            Create
          </button>
        </>
      }
    >
      <div className="stack">
        {err && <Alert tone="down">{err}</Alert>}
        <Segmented label="Type" full value={kind} onChange={setKind} items={[{ id: 'silence', label: 'Silence emails' }, { id: 'maintenance', label: 'Maintenance window' }]} />
        <div className="field">
          <span className="field-label">Applies to</span>
          <Segmented label="Applies to" value={by} onChange={setBy} items={[{ id: 'monitors', label: 'Monitors' }, { id: 'service', label: 'Service' }, { id: 'cluster', label: 'Cluster' }, { id: 'owner', label: 'Owner' }]} />
        </div>
        {by === 'monitors' ? (
          <div className="card" style={{ maxHeight: 260, overflowY: 'auto', padding: 10 }}>
            <div className="stack-sm">
              {checks.map((c) => (
                <label key={c.id} className="check">
                  <input type="checkbox" checked={ids.includes(c.id)} onChange={(e) => setIds(e.target.checked ? [...ids, c.id] : ids.filter((x) => x !== c.id))} />
                  {c.service} – {c.operation} <span className="muted small">({c.cluster})</span>
                </label>
              ))}
            </div>
          </div>
        ) : (
          <Field label={by[0].toUpperCase() + by.slice(1)}>
            {(fid) => (
              <select id={fid} className="select" value={value} onChange={(e) => setValue(e.target.value)}>
                <option value="">Choose…</option>
                {distinct(by).map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
            )}
          </Field>
        )}
        <div className="form-grid">
          <Field label="Starts" hint="Leave empty to start now (your local time)">
            {(fid) => <input id={fid} type="datetime-local" className="input" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />}
          </Field>
          <Field label="Duration">
            {(fid) => (
              <select id={fid} className="select" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
                {[15, 30, 60, 120, 240, 480, 720, 1440, 2880, 10080].map((m) => (
                  <option key={m} value={m}>
                    {m < 60 ? `${m} minutes` : m < 1440 ? `${m / 60} hour${m > 60 ? 's' : ''}` : `${m / 1440} day${m > 1440 ? 's' : ''}`}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
        <Field label="Reason" hint="Shown to everyone and kept in the audit log">
          {(fid) => <textarea id={fid} className="textarea" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Vendor maintenance CHG-2211" />}
        </Field>
      </div>
    </Drawer>
  );
}
