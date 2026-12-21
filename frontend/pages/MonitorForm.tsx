import { splitEndpoint, samplePaths } from '../components/monitorInput';
import { useEffect, useState, type ReactNode } from 'react';
import { CheckCircle2, Plus, Save, Trash2, XCircle, Zap } from 'lucide-react';
import { ApiError, api, canOperate, errorText, post, put, usePoll, type Issue, type Me } from '../services/api';
import type { Entity, Meta } from '../types';
import { Alert, Card, ChipsInput, Field, PageHeader, Segmented, Skeleton, Switch, go, useToast } from '../components';
import { loadDefinition } from './Monitors';

type Json = Record<string, unknown>;
type KV = { k: string; v: string }[];
type AssertRow = { path: string; op: string; value: string };

interface FormState {
  id: string;
  service: string;
  operation: string;
  description: string;
  cluster: string;
  scope: 'internal' | 'external';
  importance: string;
  verifies: string;
  owner: string;
  consumers: string[];
  tags: string[];
  runbook: string;
  configKey: string;
  enabled: boolean;
  disabledReason: string;
  urlMode: 'literal' | 'env';
  baseUrl: string;
  urlEnv: string;
  auth: string;
  type: 'rest' | 'graphql';
  method: string;
  path: string;
  params: KV;
  headers: KV;
  reviewed: { by:string; date:string; note:string };
  body: string;
  query: string;
  operationName: string;
  variables: string;
  status: string[];
  contentType: string;
  json: boolean;
  noGraphQLErrors: boolean;
  assertions: AssertRow[];
  interval: string;
  offset: string;
  timeoutMs: number;
  latencyBudgetMs: number;
  retries: number;
  notifyGroup: string;
  notifyOwner: boolean;
  failuresToOpen: string;
  repeat: string;
  escalateAfter: string;
}

const EMPTY: FormState = {
  id: '',
  service: '',
  operation: '',
  description: '',
  cluster: '',
  scope: 'internal',
  importance: 'high',
  verifies: 'health-endpoint',
  owner: '',
  consumers: [],
  tags: [],
  runbook: '',
  configKey: '',
  enabled: true,
  disabledReason: '',
  urlMode: 'literal',
  baseUrl: '',
  urlEnv: '',
  auth: '',
  type: 'rest',
  method: 'GET',
  path: '/',
  params: [],
  headers: [],
  reviewed: {by:'',date:'',note:''},
  body: '',
  query: '',
  operationName: '',
  variables: '',
  status: ['200'],
  contentType: '',
  json: true,
  noGraphQLErrors: true,
  assertions: [],
  interval: '',
  offset: '',
  timeoutMs: 5000,
  latencyBudgetMs: 2000,
  retries: 0,
  notifyGroup: '',
  notifyOwner: true,
  failuresToOpen: '',
  repeat: '',
  escalateAfter: '',
};

const toKV = (o: unknown): KV => Object.entries((o as Record<string, string>) ?? {}).map(([k, v]) => ({ k, v: String(v) }));
const fromKV = (kv: KV) => (kv.filter((r) => r.k.trim()).length ? Object.fromEntries(kv.filter((r) => r.k.trim()).map((r) => [r.k.trim(), r.v])) : undefined);
const str = (v: unknown) => (v == null ? '' : String(v));
const parseValue = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

function fromBody(b: Json): FormState {
  const r = (b.request ?? {}) as Json;
  const e = (b.expect ?? {}) as Json;
  const s = (b.schedule ?? {}) as Json;
  const p = (b.policy ?? {}) as Json;
  const assertions = ((e.assertions as Json[]) ?? []).map((a): AssertRow => {
    const op = ['equals', 'oneOf', 'exists', 'nonEmpty', 'type'].find((k) => k in a) ?? 'exists';
    const raw = a[op];
    return { path: str(a.path), op, value: op === 'exists' || op === 'nonEmpty' ? '' : typeof raw === 'string' && op !== 'oneOf' ? raw : JSON.stringify(raw) };
  });
  return {
    ...EMPTY,
    id: str(b.id),
    service: str(b.service),
    operation: str(b.operation),
    description: str(b.description),
    cluster: str(b.cluster),
    scope: (b.scope as 'internal' | 'external') ?? 'internal',
    importance: str(b.importance) || 'high',
    verifies: str(b.verifies) || 'health-endpoint',
    owner: str(b.owner),
    consumers: (b.consumers as string[]) ?? [],
    tags: (b.tags as string[]) ?? [],
    runbook: str(b.runbook),
    configKey: str(b.configKey),
    enabled: b.enabled !== false,
    disabledReason: str(b.disabledReason),
    urlMode: b.urlEnv ? 'env' : 'literal',
    baseUrl: str(b.baseUrl),
    urlEnv: str(b.urlEnv),
    auth: str(b.auth),
    type: (r.type as 'rest' | 'graphql') ?? 'rest',
    method: str(r.method) || 'GET',
    path: r.path === undefined ? '' : str(r.path),
    params: toKV(r.params),
    headers: toKV(r.headers),
    reviewed: (r.reviewed as FormState["reviewed"]) ?? EMPTY.reviewed,
    body: r.body === undefined ? '' : JSON.stringify(r.body, null, 2),
    query: str(r.query),
    operationName: str(r.operationName),
    variables: r.variables === undefined ? '' : JSON.stringify(r.variables, null, 2),
    status: ((e.status as number[]) ?? [200]).map(String),
    contentType: str(e.contentType),
    json: e.json !== false,
    noGraphQLErrors: e.noGraphQLErrors !== false,
    assertions,
    interval: s.interval === undefined ? '' : str(s.interval),
    offset: s.offset === undefined ? '' : str(s.offset),
    timeoutMs: Number(b.timeoutMs ?? 5000),
    latencyBudgetMs: Number(b.latencyBudgetMs ?? 2000),
    retries: Number(((b.retry as Json) ?? {}).attempts ?? 0),
    notifyGroup: str(b.notifyGroup),
    notifyOwner: b.notifyOwner !== false,
    failuresToOpen: p.failuresToOpen === undefined ? '' : str(p.failuresToOpen),
    repeat: p.repeat === undefined ? '' : str(p.repeat),
    escalateAfter: p.escalateAfter === undefined ? '' : str(p.escalateAfter),
  };
}

/** Builds the stored definition. Fields the form does not manage (for example a GraphQL review record) are kept from the original. */
function toBody(f: FormState, original: Json): Json {
  const out: Json = { ...original };
  const set = (k: string, v: unknown) => {
    if (v === undefined || v === '' || (Array.isArray(v) && !v.length)) delete out[k];
    else out[k] = v;
  };
  set('service', f.service.trim());
  set('operation', f.operation.trim());
  set('description', f.description.trim());
  set('cluster', f.cluster.trim());
  out.scope = f.scope;
  out.importance = f.importance;
  out.verifies = f.verifies;
  set('owner', f.owner.trim());
  out.consumers = f.consumers;
  out.tags = f.tags;
  set('runbook', f.runbook.trim());
  set('configKey', f.configKey.trim());
  out.enabled = f.enabled;
  set('disabledReason', f.enabled ? '' : f.disabledReason.trim());
  set('baseUrl', f.urlMode === 'literal' ? f.baseUrl.trim() : '');
  set('urlEnv', f.urlMode === 'env' ? f.urlEnv.trim() : '');
  set('auth', f.auth);
  const origReq = (original.request ?? {}) as Json;
  const req: Json = { ...origReq, type: f.type, method: f.type === 'graphql' ? 'POST' : f.method };
  for (const k of ['path', 'params', 'headers', 'body', 'query', 'operationName', 'variables']) delete req[k];
  if (f.path.trim()) req.path = f.path.trim();
  const params = fromKV(f.params);
  if (params) req.params = params;
  const headers = fromKV(f.headers);
  if (headers) req.headers = headers;
  if (f.type === 'rest' && f.method === 'POST') {
    if (f.body.trim()) req.body = JSON.parse(f.body);
    req.reviewed = {by:f.reviewed.by.trim(),date:f.reviewed.date,note:f.reviewed.note.trim()};
  } else if (f.type === 'rest' || origReq.type !== 'graphql') delete req.reviewed;
  if (f.type === 'graphql') {
    req.query = f.query;
    if (f.operationName.trim()) req.operationName = f.operationName.trim();
    if (f.variables.trim()) req.variables = JSON.parse(f.variables);
  }
  out.request = req;
  const exp: Json = { status: f.status.map(Number).filter((n) => n >= 100 && n <= 599) };
  if (f.contentType.trim()) exp.contentType = f.contentType.trim();
  exp.json = f.json;
  if (f.type === 'graphql') exp.noGraphQLErrors = f.noGraphQLErrors;
  exp.assertions = f.assertions
    .filter((a) => a.path.trim() || a.op === 'exists')
    .map((a) => {
      const base: Json = { path: a.path.trim() };
      if (a.op === 'exists' || a.op === 'nonEmpty') base[a.op] = true;
      else if (a.op === 'oneOf') base.oneOf = Array.isArray(parseValue(a.value)) ? parseValue(a.value) : a.value.split(',').map((x) => parseValue(x.trim()));
      else if (a.op === 'type') base.type = a.value.trim();
      else base.equals = parseValue(a.value);
      return base;
    });
  out.expect = exp;
  out.timeoutMs = Number(f.timeoutMs);
  out.latencyBudgetMs = Number(f.latencyBudgetMs);
  const sched: Json = {};
  if (f.interval.trim()) sched.interval = f.interval.trim();
  if (f.offset.trim()) sched.offset = f.offset.trim();
  set('schedule', Object.keys(sched).length ? sched : undefined);
  set('retry', f.retries > 0 ? { attempts: f.retries, backoffMs: 500 } : undefined);
  set('notifyGroup', f.notifyGroup);
  out.notifyOwner = f.notifyOwner;
  const pol: Json = { ...((original.policy as Json) ?? {}) };
  for (const k of ['failuresToOpen', 'repeat', 'escalateAfter'] as const) delete pol[k];
  if (f.failuresToOpen) pol.failuresToOpen = Number(f.failuresToOpen);
  if (f.repeat) pol.repeat = f.repeat;
  if (f.escalateAfter) pol.escalateAfter = f.escalateAfter;
  set('policy', Object.keys(pol).length ? pol : undefined);
  delete out.id;
  return out;
}

const who = (t: string) => (t.startsWith('owner:') ? `${t.slice(6)} (owner team)` : t);

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 79);

function Section({ title, desc, children }: { title: string; desc: ReactNode; children: ReactNode }) {
  return (
    <div className="form-section">
      <div>
        <h3>{title}</h3>
        <div className="desc">{desc}</div>
      </div>
      <div className="form-grid">{children}</div>
    </div>
  );
}

function KVEditor({ value, onChange, keyLabel, valueLabel }: { value: KV; onChange: (v: KV) => void; keyLabel: string; valueLabel: string }) {
  return (
    <div className="stack-sm">
      {value.map((r, i) => (
        <div className="kv-row" key={i}>
          <input className="input" aria-label={keyLabel} placeholder={keyLabel} value={r.k} onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, k: e.target.value } : x)))} />
          <input className="input" aria-label={valueLabel} placeholder={valueLabel} value={r.v} onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, v: e.target.value } : x)))} />
          <button type="button" className="btn btn-ghost btn-icon" aria-label="Remove" onClick={() => onChange(value.filter((_, j) => j !== i))}>
            <Trash2 size={15} />
          </button>
        </div>
      ))}
      <div>
        <button type="button" className="btn btn-sm" onClick={() => onChange([...value, { k: '', v: '' }])}>
          <Plus size={14} /> Add
        </button>
      </div>
    </div>
  );
}

interface TestResult {
  ran: boolean;
  target?: string;
  outcome: string;
  reasonCode: string;
  httpStatus?: number | null;
  durationMs?: number;
  detail?: string | null;
  observed?: string | null;
  expected?: string;
  route?: { notify: string[]; escalate: string[]; rules: string[] };
}

export function MonitorEditor({ me, id, cloneOf }: { me: Me | null; id?: string; cloneOf?: string }) {
  const meta = usePoll<Meta>('/meta', 0).data;
  const owners = usePoll<{ items: Entity[] }>('/config/owner', 0).data?.items ?? [];
  const contacts = usePoll<{ items: Entity[] }>('/config/contact', 0).data?.items ?? [];
  const auths = usePoll<{ items: Entity[] }>('/config/auth', 0).data?.items ?? [];
  const policies = usePoll<{ items: Entity[] }>('/config/policy', 0).data?.items ?? [];
  const [f, setF] = useState<FormState | null>(id || cloneOf ? null : EMPTY);
  const [original, setOriginal] = useState<Json>({});
  const [version, setVersion] = useState<number | undefined>();
  const [idTouched, setIdTouched] = useState(!!id);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<TestResult | null>(null);
  const [endpoint, setEndpoint] = useState('');
  const [sample, setSample] = useState('');
  const [testing, setTesting] = useState(false);
  const [note, setNote] = useState('');
  const toast = useToast();

  useEffect(() => {
    const src = id ?? cloneOf;
    if (!src) return;
    loadDefinition(src)
      .then((d) => {
        const body = d.entity.body;
        setOriginal(body);
        const st = fromBody({ ...body, id: src });
        if (cloneOf) {
          setF({ ...st, reviewed: EMPTY.reviewed, id: `${src}-copy`, operation: `${st.operation} (copy)` });
          setIdTouched(true);
        } else {
          setF(st);
          setVersion(d.entity.version);
        }
      })
      .catch((e) => setErr(errorText(e)));
  }, [id, cloneOf]);

  if (!canOperate(me) && me) return <Alert tone="warn" title="Editor access is needed to add or edit monitors" />;
  if (err && !f) return <Alert tone="down" title="The monitor could not be loaded">{err}</Alert>;
  if (!f || !meta) return <Skeleton rows={10} />;

  const upd = (patch: Partial<FormState>) => {
    setTest(null);
    setF((cur) => {
      const next = { ...cur!, ...patch };
      if (!id && !idTouched && ('service' in patch || 'operation' in patch || 'cluster' in patch)) next.id = slug([next.service, next.operation].filter(Boolean).join('-') + (next.cluster ? `.${next.cluster}` : ''));
      return next;
    });
  };
  const issueFor = (field: string) => issues.find((i) => i.severity === 'error' && new RegExp(`\\]\\.${field}(\\.|$|\\[)`).test(i.path))?.message ?? null;

  const build = (): Json | null => {
    try {
      if (f.urlMode === "literal" && endpoint.trim()) {
        setErr('Select Use URL or clear the pasted URL before continuing.');
        window.scrollTo({top:0});
        return null;
      }
      if (f.type === 'rest' && f.method === 'POST' && Object.values(f.reviewed).some(x => !x.trim())) {
        setErr('Complete the POST review with reviewer, date and read-only or dry-run confirmation.');
        window.scrollTo({top:0});
        return null;
      }
      return toBody(f, original);
    } catch (e) {
      window.scrollTo({top:0});
      setErr(`Invalid JSON: ${(e as Error).message}`);
      return null;
    }
  };

  const save = async () => {
    setErr(null);
    setIssues([]);
    const body = build();
    if (!body) return;
    if (!f.id) return setErr('Monitor id is required');
    setBusy(true);
    try {
      const r = await put<{ warnings: Issue[] }>(`/config/monitor/${encodeURIComponent(f.id)}`, { body, ifVersion: version, note: note.trim() || undefined });
      toast(id ? 'Monitor saved. Changes are live.' : 'Monitor created. The first check runs within one interval.');
      if (r.warnings?.length) toast(`Saved with warnings: ${r.warnings.map((w) => w.message).join('; ')}`, 'error');
      go(`/monitors/${encodeURIComponent(f.id)}`);
    } catch (e) {
      if (e instanceof ApiError && e.issues.length) setIssues(e.issues);
      setErr(e instanceof ApiError && e.status === 409 ? `${e.message}. Someone else changed this monitor; reload the page to see their version.` : errorText(e));
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } finally {
      setBusy(false);
    }
  };

  const runTest = async () => {
    setTest(null);
    setErr(null);
    setIssues([]);
    const body = build();
    if (!body) return;
    setTesting(true);
    try {
      setTest(await post<TestResult>('/monitors/test', { monitor: { ...body, id: f.id || 'unsaved-monitor' } }));
    } catch (e) {
      if (e instanceof ApiError && e.issues.length) setIssues(e.issues);
      setErr(errorText(e));
    } finally {
      window.scrollTo({top:0});
      setTesting(false);
    }
  };

  const policy = { ...(meta.defaultPolicies[f.importance] ?? {}), ...(policies.find((p) => p.id === f.importance)?.body ?? {}) } as Record<string, unknown>;
  const errors = issues.filter((i) => i.severity === 'error');

  return (
    <div>
      <PageHeader
        title={id ? `Edit ${f.service || id}` : cloneOf ? 'Duplicate monitor' : 'New monitor'}
        sub={id ? <span className="mono">{id}</span> : 'Describe the API call Pulse should make, what a good answer looks like, and who to tell when it fails.'}
        actions={
          <>
            <button type="button" className="btn" onClick={() => history.back()}>
              Cancel
            </button>
            {canOperate(me) && (
              <button type="button" className="btn" disabled={testing} onClick={() => void runTest()}>
                <Zap size={15} /> {testing ? 'Testing…' : 'Test now'}
              </button>
            )}
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void save()}>
              <Save size={15} /> {id ? 'Save changes' : 'Create monitor'}
            </button>
          </>
        }
      />

      {meta.mockBaseUrl && <Alert tone="info" title="Local testing">
        Use {meta.mockBaseUrl}/openservice/healthz for GET or {meta.mockBaseUrl}/openservice/preview for POST with <code>{'{"dryRun":true}'}</code>. Both return <code>{'{"status":"UP"}'}</code> when healthy. Local mode only calls loopback addresses.
      </Alert>}
      {(err || errors.length > 0) && (
        <div style={{ marginBottom: 16 }}>
          <Alert tone="down" title={err ?? 'Please fix the following'}>
            {errors.length > 0 && (
              <ul>
                {errors.map((i, n) => (
                  <li key={n}>
                    <span className="mono xs">{i.path}</span> – {i.message}
                  </li>
                ))}
              </ul>
            )}
          </Alert>
        </div>
      )}

      {test && (
        <div style={{ marginBottom: 16 }}>
          <Alert tone={test.ran && (test.outcome === 'ok' || test.outcome === 'slow') ? 'ok' : 'down'} title={test.ran ? `Test ${test.outcome === 'ok' ? 'passed' : test.outcome}: ${test.reasonCode} in ${test.durationMs} ms` : `Cannot run: ${test.detail}`}>
            {test.ran && (
              <div className="stack-sm small" style={{ marginTop: 4 }}>
                <span>
                  {test.target} → HTTP {test.httpStatus ?? '—'}
                  {test.detail ? ` · ${test.detail}` : ''}
                </span>
                {test.observed && <span className="mono xs">Observed: {test.observed}</span>}
                {test.route && <span>Would email: {test.route.notify.map(who).join(', ') || 'nobody'}{test.route.escalate.length ? `; escalate to ${test.route.escalate.map(who).join(', ')}` : ''}</span>}
                <span className="muted">The test result is not stored and sends no email.</span>
              </div>
            )}
          </Alert>
        </div>
      )}

      <div className="card" style={{ padding: '0 22px' }}>
        <Section title="What is monitored" desc="How the API appears in dashboards, reports and alert emails.">
          <Field label="Service" hint="The system that provides the API, e.g. Workspace Manager" error={issueFor('service')}>
            {(i) => <input id={i} className="input" value={f.service} onChange={(e) => upd({ service: e.target.value })} />}
          </Field>
          <Field label="Operation" hint="What is called, e.g. readiness or list clusters" error={issueFor('operation')}>
            {(i) => <input id={i} className="input" value={f.operation} onChange={(e) => upd({ operation: e.target.value })} />}
          </Field>
          <Field label="Cluster or location" error={issueFor('cluster')}>
            {(i) => <input id={i} className="input" value={f.cluster} onChange={(e) => upd({ cluster: e.target.value })} placeholder="shared, cluster-a, eu-west…" />}
          </Field>
          <Field label="Monitor id" hint={id ? 'Ids cannot change after creation' : 'Lowercase; used in URLs and the API'}>
            {(i) => (
              <input
                id={i}
                className="input mono"
                value={f.id}
                disabled={!!id}
                onChange={(e) => {
                  setIdTouched(true);
                  upd({ id: e.target.value });
                }}
              />
            )}
          </Field>
          <div className="field">
            <span className="field-label">Scope</span>
            <Segmented label="Scope" value={f.scope} onChange={(v) => upd({ scope: v })} items={[{ id: 'internal', label: 'Internal API' }, { id: 'external', label: 'External API' }]} />
          </div>
          <div className="field">
            <span className="field-label">Importance</span>
            <Segmented label="Importance" value={f.importance} onChange={(v) => upd({ importance: v })} items={meta.importance.map((i) => ({ id: i, label: <span className={`imp ${i}`}>{i}</span> }))} />
          </div>
          <Field label="Owner team" hint="Notified by default" error={issueFor('owner')}>
            {(i) => (
              <select id={i} className="select" value={f.owner} onChange={(e) => upd({ owner: e.target.value })}>
                <option value="">Select a team…</option>
                {owners.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.id}
                  </option>
                ))}
                {f.owner && !owners.some((o) => o.id === f.owner) && <option value={f.owner}>{f.owner}</option>}
              </select>
            )}
          </Field>
          <Field label="What a pass proves" hint="How much of the API a successful check exercises">
            {(i) => (
              <select id={i} className="select" value={f.verifies} onChange={(e) => upd({ verifies: e.target.value })}>
                {meta.verifies.map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Used by" hint="Orion features or plugins that depend on this API" error={issueFor('consumers')} full>
            {(i) => <ChipsInput id={i} value={f.consumers} onChange={(v) => upd({ consumers: v })} placeholder="e.g. catalog, scaffolder — press Enter after each" />}
          </Field>
          <Field label="Description" full>
            {(i) => <textarea id={i} className="textarea" rows={2} value={f.description} onChange={(e) => upd({ description: e.target.value })} />}
          </Field>
          <Field label="Tags" hint="Used by routing rules and filters">
            {(i) => <ChipsInput id={i} value={f.tags} onChange={(v) => upd({ tags: v })} />}
          </Field>
          <Field label="Runbook URL" error={issueFor('runbook')}>
            {(i) => <input id={i} className="input" value={f.runbook} onChange={(e) => upd({ runbook: e.target.value })} placeholder="https://…" />}
          </Field>
        </Section>

        <Section title="Request" desc={<>Read-only calls only. The host must be on the allowed host list ({meta.allowedHosts.length} entries). Redirects are never followed and TLS is always verified.</>}>
          <div className="field full">
            <span className="field-label">Endpoint address</span>
            <Segmented label="Address source" value={f.urlMode} onChange={(v) => upd({ urlMode: v })} items={[{ id: 'literal', label: 'Base URL' }, { id: 'env', label: 'From environment variable' }]} />
          </div>
          {f.urlMode === 'literal' && <div className="field full">
            <label htmlFor="paste-url" className="field-label">Paste full URL without credentials</label>
            <div className="row">
              <input id="paste-url" className="input mono" placeholder="https://api.example.internal/v1/health?region=west" value={endpoint} onChange={e=>setEndpoint(e.target.value)}/>
              <button type="button" className="btn nowrap" disabled={!endpoint.trim()} onClick={()=>{
                try {
                  upd(splitEndpoint(endpoint));
                  setEndpoint('');
                  toast('Replaced base URL, path and parameters. Review them below.');
                } catch(e) { toast(errorText(e),'error'); }
              }}>Use URL</button>
            </div>
          </div>}
          {f.urlMode === 'literal' ? (
            <Field label="Base URL" hint={meta.mockBaseUrl ? `Local demo API: ${meta.mockBaseUrl}` : 'For example https://api.example.internal'} error={issueFor('baseUrl')} full>
              {(i) => <input id={i} className="input mono" value={f.baseUrl} onChange={(e) => upd({ baseUrl: e.target.value })} placeholder="https://" />}
            </Field>
          ) : (
            <Field label="Environment variable" hint="Read from the server environment" error={issueFor('urlEnv')} full>
              {(i) => <input id={i} className="input mono" value={f.urlEnv} onChange={(e) => upd({ urlEnv: e.target.value.toUpperCase() })} placeholder="WORKSPACE_MANAGER_URL" />}
            </Field>
          )}
          <div className="field">
            <span className="field-label">API type</span>
            <Segmented label="API type" value={f.type} onChange={(v) => upd({ type: v, method: v === 'graphql' ? 'POST' : f.method })} items={[{ id: 'rest', label: 'REST' }, { id: 'graphql', label: 'GraphQL' }]} />
          </div>
          <Field label="Method">
            {(i) => (
              <select id={i} className="select" value={f.method} disabled={f.type === 'graphql'} onChange={(e) => upd({ method: e.target.value, ...(e.target.value === "HEAD" ? {json:false} : {}) })}>
                {(meta.methods[f.type] ?? ['GET']).map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Path" hint="Starts with /; put query values in Parameters" error={issueFor('request\\.path')} full>
            {(i) => <input id={i} className="input mono" value={f.path} onChange={(e) => upd({ path: e.target.value })} placeholder="/api/health" />}
          </Field>
          <Field label="Authentication" hint="Select a profile from Settings → Authentication.">
            {(i) => (
              <select id={i} className="select" value={f.auth} onChange={(e) => upd({ auth: e.target.value })}>
                <option value="">None</option>
                {auths.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.id} ({String((a.body as Json).type)})
                  </option>
                ))}
              </select>
            )}
          </Field>
          <div />
          {f.type === 'graphql' && (
            <>
              <Field label="GraphQL query" hint="Queries only; mutations and subscriptions are refused" error={issueFor('request\\.query')} full>
                {(i) => <textarea id={i} className="textarea code" rows={6} value={f.query} onChange={(e) => upd({ query: e.target.value })} placeholder="query Health { __typename }" />}
              </Field>
              <Field label="Operation name">{(i) => <input id={i} className="input" value={f.operationName} onChange={(e) => upd({ operationName: e.target.value })} />}</Field>
              <Field label="Variables (JSON)">{(i) => <textarea id={i} className="textarea code" rows={3} value={f.variables} onChange={(e) => upd({ variables: e.target.value })} placeholder="{}" />}</Field>
            </>
          )}
          {f.type === 'rest' && f.method === 'POST' && (
            <>
            <Field label="Reviewed by" hint="Required for REST POST">
              {i=><input className="input" id={i} value={f.reviewed.by} onChange={e=>upd({reviewed:{...f.reviewed,by:e.target.value}})}/>}
            </Field>
            <Field label="Review date">
              {i=><input className="input" id={i} type="date" value={f.reviewed.date} onChange={e=>upd({reviewed:{...f.reviewed,date:e.target.value}})}/>}
            </Field>
            <Field label="Review note" full hint="Explain why repeating this request is safe. Use only read-only or dry-run endpoints.">
              {i=><input className="input" id={i} value={f.reviewed.note} onChange={e=>upd({reviewed:{...f.reviewed,note:e.target.value}})}/>}
            </Field>
            <Field label="Request body (JSON)" hint="POST is accepted only for reviewed read or dry-run endpoints" full>
              {(i) => <textarea id={i} className="textarea code" rows={4} value={f.body} onChange={(e) => upd({ body: e.target.value })} />}
            </Field>
            </>
          )}
          <div className="field full">
            <span className="field-label">Parameters</span>
            <KVEditor value={f.params} onChange={(v) => upd({ params: v })} keyLabel="Name" valueLabel="Value" />
          </div>
          <div className="field full">
            <span className="field-label">Headers</span>
            <KVEditor value={f.headers} onChange={(v) => upd({ headers: v })} keyLabel="Header" valueLabel="Value (no secrets — use Authentication)" />
          </div>
        </Section>

        <Section title="Expected response" desc="A check passes only if every condition holds. JSON paths use JSON Pointer, e.g. /status or /items/0/id.">
          <Field label="Accepted HTTP status codes">{(i) => <ChipsInput id={i} value={f.status} onChange={(v) => upd({ status: v.filter((x) => /^\d{3}$/.test(x)) })} />}</Field>
          <Field label="Content type contains" hint="Optional">
            {(i) => <input id={i} className="input" value={f.contentType} onChange={(e) => upd({ contentType: e.target.value })} placeholder="application/json" />}
          </Field>
          <label className="check">
            <input type="checkbox" checked={f.json} onChange={(e) => upd({ json: e.target.checked })} /> Response must be valid JSON
          </label>
          {f.type === 'graphql' && (
            <label className="check">
              <input type="checkbox" checked={f.noGraphQLErrors} onChange={(e) => upd({ noGraphQLErrors: e.target.checked })} /> Fail if the response contains GraphQL errors
            </label>
          )}
          <div className="field full">
            <details>
              <summary className="drill">Build checks from a sample JSON response</summary>
              <p className="small muted">Paste a sanitized example. Only field paths are added, up to 50, using the first array item. Remove dynamic fields or change a condition to equals.</p>
              <textarea className="textarea code" aria-label="Sample JSON response" rows={4} placeholder={'{"status":"UP"}'} value={sample} onChange={e=>setSample(e.target.value)}/>
              <button className="btn btn-sm" type="button" disabled={!sample.trim()} onClick={()=>{
                try {
                  const paths = samplePaths(sample).filter(path => !f.assertions.some(a=>a.path===path));
                  upd({json:true,assertions:[...f.assertions,...paths.map(path=>({path,op:'exists',value:''}))]});
                  setSample('');
                  toast('Added ' + paths.length + ' field checks.');
                } catch(e) { toast(errorText(e),'error'); }
              }}>Add field checks</button>
            </details>
            <span className="field-label">Body assertions</span>
            <div className="stack-sm">
              {f.assertions.map((a, n) => (
                <div className="assert-row" key={n}>
                  <input className="input mono" aria-label="JSON path" placeholder="/status" value={a.path} onChange={(e) => upd({ assertions: f.assertions.map((x, j) => (j === n ? { ...x, path: e.target.value } : x)) })} />
                  <select className="select" aria-label="Condition" value={a.op} onChange={(e) => upd({ assertions: f.assertions.map((x, j) => (j === n ? { ...x, op: e.target.value } : x)) })}>
                    <option value="equals">equals</option>
                    <option value="oneOf">is one of</option>
                    <option value="exists">exists</option>
                    <option value="nonEmpty">is not empty</option>
                    <option value="type">has type</option>
                  </select>
                  {a.op === 'exists' || a.op === 'nonEmpty' ? (
                    <span />
                  ) : a.op === 'type' ? (
                    <select className="select" aria-label="Type" value={a.value} onChange={(e) => upd({ assertions: f.assertions.map((x, j) => (j === n ? { ...x, value: e.target.value } : x)) })}>
                      <option value="">Choose…</option>
                      {['string', 'number', 'boolean', 'object', 'array', 'null'].map((t) => (
                        <option key={t}>{t}</option>
                      ))}
                    </select>
                  ) : (
                    <input className="input mono" aria-label="Expected value" placeholder={a.op === 'oneOf' ? 'UP, DEGRADED' : 'UP'} value={a.value} onChange={(e) => upd({ assertions: f.assertions.map((x, j) => (j === n ? { ...x, value: e.target.value } : x)) })} />
                  )}
                  <button type="button" className="btn btn-ghost btn-icon" aria-label="Remove assertion" onClick={() => upd({ assertions: f.assertions.filter((_, j) => j !== n) })}>
                    <Trash2 size={15} />
                  </button>
                </div>
              ))}
              <div>
                <button type="button" className="btn btn-sm" onClick={() => upd({ assertions: [...f.assertions, { path: '', op: 'equals', value: '' }] })}>
                  <Plus size={14} /> Add assertion
                </button>
              </div>
            </div>
          </div>
          <Field label="Timeout (ms)" error={issueFor('timeoutMs')}>
            {(i) => <input id={i} type="number" className="input" min={100} max={60000} value={f.timeoutMs} onChange={(e) => upd({ timeoutMs: Number(e.target.value) })} />}
          </Field>
          <Field label="Latency budget (ms)" hint="Slower answers count as slow, not failed" error={issueFor('latencyBudgetMs')}>
            {(i) => <input id={i} type="number" className="input" min={10} max={60000} value={f.latencyBudgetMs} onChange={(e) => upd({ latencyBudgetMs: Number(e.target.value) })} />}
          </Field>
        </Section>

        <Section title="Schedule and alerting" desc={<>Leave a field empty to use the <strong>{f.importance}</strong> policy default. Routing rules may add more recipients.</>}>
          <Field label="Check every" hint={`Default ${String(policy.interval ?? '—')}`} error={issueFor('schedule')}>
            {(i) => <input id={i} className="input" value={f.interval} onChange={(e) => upd({ interval: e.target.value.trim() })} placeholder={String(policy.interval ?? '')} />}
          </Field>
          <Field label="Offset within the interval" hint="Spreads load, e.g. 10s">
            {(i) => <input id={i} className="input" value={f.offset} onChange={(e) => upd({ offset: e.target.value.trim() })} placeholder="0s" />}
          </Field>
          <Field label="Open an incident after (failures)" hint={`Default ${String(policy.failuresToOpen ?? '—')}`}>
            {(i) => <input id={i} type="number" min={1} max={20} className="input" value={f.failuresToOpen} onChange={(e) => upd({ failuresToOpen: e.target.value })} placeholder={String(policy.failuresToOpen ?? '')} />}
          </Field>
          <Field label="Retry a failed request" hint="Immediate retries before a failure counts">
            {(i) => (
              <select id={i} className="select" value={f.retries} onChange={(e) => upd({ retries: Number(e.target.value) })}>
                <option value={0}>No retry</option>
                <option value={1}>Once</option>
                <option value={2}>Twice</option>
              </select>
            )}
          </Field>
          <Field label="Reminder emails" hint={`Default ${String(policy.repeat ?? '—')}. A duration, "digest" or "never".`}>
            {(i) => <input id={i} className="input" value={f.repeat} onChange={(e) => upd({ repeat: e.target.value.trim() })} placeholder={String(policy.repeat ?? '')} />}
          </Field>
          <Field label="Escalate after" hint={`Default ${String(policy.escalateAfter ?? '—')}. A duration or "never".`}>
            {(i) => <input id={i} className="input" value={f.escalateAfter} onChange={(e) => upd({ escalateAfter: e.target.value.trim() })} placeholder={String(policy.escalateAfter ?? '')} />}
          </Field>
          <Field label="Contact point" hint="Who receives the alert emails" error={issueFor('notifyGroup')}>
            {(i) => (
              <select id={i} className="select" value={f.notifyGroup} onChange={(e) => upd({ notifyGroup: e.target.value })}>
                <option value="">None (owner and routing rules only)</option>
                {contacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.id}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <div className="field">
            <span className="field-label">Also email the owner team</span>
            <div className="row">
              <Switch checked={f.notifyOwner} label="Email the owner team" onChange={(v) => upd({ notifyOwner: v })} />
              <span className="small muted">{f.notifyOwner ? `Yes, ${f.owner || 'the owner'} is emailed` : 'No'}</span>
            </div>
          </div>
        </Section>

        <Section title="Status and change note" desc="Paused monitors keep their history but run no checks and send no alerts.">
          <div className="field">
            <span className="field-label">Monitoring active</span>
            <div className="row">
              <Switch checked={f.enabled} label="Monitoring active" onChange={(v) => upd({ enabled: v })} />
              <span className="small muted">{f.enabled ? 'Active' : 'Paused'}</span>
            </div>
          </div>
          {!f.enabled ? (
            <Field label="Reason for pausing" error={issueFor('disabledReason')}>
              {(i) => <input id={i} className="input" value={f.disabledReason} onChange={(e) => upd({ disabledReason: e.target.value })} />}
            </Field>
          ) : (
            <div />
          )}
          <Field label="Change note" hint="Kept in the change history and audit log" full>
            {(i) => <input id={i} className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Onboard Workspace Manager for cluster B (CHG-1234)" />}
          </Field>
        </Section>
      </div>
      <div className="row" style={{ justifyContent: 'flex-end', marginTop: 16, gap: 8 }}>
        {test && (test.ran && (test.outcome === 'ok' || test.outcome === 'slow') ? <CheckCircle2 size={16} color="var(--ok)" /> : <XCircle size={16} color="var(--down)" />)}
        <button type="button" className="btn" onClick={() => history.back()}>
          Cancel
        </button>
        {canOperate(me) && (
          <button type="button" className="btn" disabled={testing} onClick={() => void runTest()}>
            <Zap size={15} /> Test now
          </button>
        )}
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void save()}>
          <Save size={15} /> {id ? 'Save changes' : 'Create monitor'}
        </button>
      </div>
    </div>
  );
}

export const fetchMeta = () => api<Meta>('/meta');
