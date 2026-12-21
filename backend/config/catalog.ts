import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse as parseGraphQL, Kind } from 'graphql';
import YAML from 'yaml';
import { catalogSchema, type AuthProfile, type CatalogInput, type CheckInput, type Importance, type PolicyInput, type RoutingRule, importanceLevels } from './schema.js';
import { parseDuration } from '../util/time.js';
import { displayUrl } from '../util/sanitize.js';
import { secretPresent } from './secrets.js';

export type Mode = 'local' | 'production';

export interface ValidationIssue {
  severity: 'error' | 'warning';
  path: string;
  message: string;
}

export class CatalogError extends Error {
  constructor(public issues: ValidationIssue[]) {
    super(`catalog is invalid:\n${issues.filter((i) => i.severity === 'error').map((i) => `  - ${i.path}: ${i.message}`).join('\n')}`);
  }
}

export interface ResolvedPolicy {
  intervalMs: number;
  failuresToOpen: number;
  slowToDegrade: number;
  successesToResolve: number;
  repeatMs: number | null;
  digestOnly: boolean;
  escalateAfterMs: number | null;
}

type Req = NonNullable<CheckInput['request']>;
type Exp = NonNullable<CheckInput['expect']>;

export interface ResolvedCheck extends Omit<CheckInput, 'request' | 'expect' | 'environment' | 'policy' | 'schedule'> {
  environment: string;
  request: Req;
  expect: Exp;
  policy: ResolvedPolicy;
  offsetMs: number;
  /** Full target URL including path (no query string; params are added at request time). */
  url?: string;
  /** origin + path, safe to show and store. */
  displayUrl: string;
  /** Set when the check cannot run as configured (unresolved URL, host not approved...). Never falls back. */
  configError?: string;
  expectedSummary: string;
}

export interface RuntimeCatalog {
  revisionId: string;
  environment: string;
  mode: Mode;
  checks: ResolvedCheck[];
  byId: Map<string, ResolvedCheck>;
  authProfiles: Record<string, AuthProfile>;
  owners: CatalogInput['owners'];
  notificationGroups: CatalogInput['notificationGroups'];
  routingRules: RoutingRule[];
  network: { allowedHosts: string[]; maxResponseBytes: number; maxConcurrency: number; perHostConcurrency: number };
  issues: ValidationIssue[];
}

export const DEFAULT_POLICIES: Record<Importance, PolicyInput> = {
  critical: { interval: '30s', failuresToOpen: 2, slowToDegrade: 3, successesToResolve: 2, repeat: '15m', escalateAfter: '15m' },
  high: { interval: '60s', failuresToOpen: 3, slowToDegrade: 3, successesToResolve: 2, repeat: '30m', escalateAfter: '30m' },
  medium: { interval: '5m', failuresToOpen: 3, slowToDegrade: 3, successesToResolve: 2, repeat: '2h', escalateAfter: '4h' },
  low: { interval: '15m', failuresToOpen: 3, slowToDegrade: 3, successesToResolve: 2, repeat: 'digest', escalateAfter: 'never' },
};

const MIN_INTERVAL_MS = 5_000;
const MAX_INTERVAL_MS = 86_400_000;
const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie)$|token|secret|password|passwd|api-?key|client-?id|session/i;

// ---------------------------------------------------------------- loading

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function deepMerge(base: unknown, over: unknown): unknown {
  if (!isObj(base) || !isObj(over)) return over === undefined ? base : over;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = deepMerge(base[k], v);
  return out;
}

/**
 * Applies an environment overlay. Overlay `checks` is a map keyed by check id holding partial
 * overrides; every other key deep-merges (arrays replace).
 */
export function applyOverlay(base: Record<string, unknown>, overlay: Record<string, unknown>, issues: ValidationIssue[]): Record<string, unknown> {
  const { checks: overChecks, ...rest } = overlay;
  const merged = deepMerge(base, rest) as Record<string, unknown>;
  if (overChecks !== undefined) {
    if (!isObj(overChecks)) {
      issues.push({ severity: 'error', path: 'overlay.checks', message: 'must be a map of check id -> partial override' });
      return merged;
    }
    const checks = Array.isArray(base.checks) ? [...(base.checks as Record<string, unknown>[])] : [];
    for (const [id, patch] of Object.entries(overChecks)) {
      const idx = checks.findIndex((c) => c.id === id);
      if (idx < 0) {
        issues.push({ severity: 'error', path: `overlay.checks.${id}`, message: 'overlay refers to a check id that is not in the catalog' });
        continue;
      }
      checks[idx] = deepMerge(checks[idx], patch) as Record<string, unknown>;
    }
    merged.checks = checks;
  }
  return merged;
}

export function readCatalogSource(catalogPath: string, overlayPath?: string): { raw: unknown; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = [];
  const parseFile = (p: string, label: string): unknown => {
    try {
      const doc = YAML.parseDocument(readFileSync(p, 'utf8'), { prettyErrors: true });
      if (doc.errors.length) {
        for (const e of doc.errors) issues.push({ severity: 'error', path: label, message: `YAML: ${e.message.split('\n')[0]}` });
        return undefined;
      }
      return doc.toJS();
    } catch (e) {
      issues.push({ severity: 'error', path: label, message: `cannot read file (${(e as NodeJS.ErrnoException).code ?? 'error'})` });
      return undefined;
    }
  };
  let raw = parseFile(catalogPath, 'catalog');
  if (overlayPath && raw !== undefined) {
    const overlay = parseFile(overlayPath, 'overlay');
    if (isObj(overlay) && isObj(raw)) raw = applyOverlay(raw, overlay, issues);
  }
  return { raw, issues };
}

// ---------------------------------------------------------------- validation (no network)

function zodPath(catalog: unknown, path: PropertyKey[]): string {
  let out = '';
  let node: unknown = catalog;
  for (const seg of path) {
    if (typeof seg === 'number') {
      const id = isObj((node as unknown[])?.[seg]) ? ((node as Record<string, unknown>[])[seg].id as string | undefined) : undefined;
      out += id ? `[${id}]` : `[${seg}]`;
      node = (node as unknown[])?.[seg];
    } else {
      out += out ? `.${String(seg)}` : String(seg);
      node = isObj(node) ? node[seg as string] : undefined;
    }
  }
  return out || '(root)';
}

export function resolvePolicy(catalog: CatalogInput, check: CheckInput): ResolvedPolicy | null {
  if (check.importance === 'unassigned') return null;
  const p = { ...DEFAULT_POLICIES[check.importance], ...(catalog.policies?.[check.importance] ?? {}), ...(check.policy ?? {}) } as PolicyInput;
  if (check.schedule?.interval !== undefined) p.interval = check.schedule.interval;
  return {
    intervalMs: parseDuration(p.interval),
    failuresToOpen: p.failuresToOpen,
    slowToDegrade: p.slowToDegrade,
    successesToResolve: p.successesToResolve,
    repeatMs: p.repeat === 'digest' || p.repeat === 'never' ? null : parseDuration(p.repeat),
    digestOnly: p.repeat === 'digest',
    escalateAfterMs: p.escalateAfter === 'never' ? null : parseDuration(p.escalateAfter),
  };
}

export function checkGraphQL(query: string): string | null {
  let doc;
  try {
    doc = parseGraphQL(query);
  } catch (e) {
    return `GraphQL syntax error: ${(e as Error).message.split('\n')[0]}`;
  }
  const ops = doc.definitions.filter((d) => d.kind === Kind.OPERATION_DEFINITION);
  if (ops.length !== 1) return 'GraphQL document must contain exactly one operation';
  const op = ops[0] as { operation: string; name?: { value: string } };
  if (op.operation !== 'query') return `GraphQL ${op.operation} operations are not allowed; only read-only queries may be probed`;
  if (!op.name) return 'GraphQL query must be named (e.g. query CheckApplication(...))';
  return null;
}

export function validateCatalog(raw: unknown): { catalog?: CatalogInput; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = [];
  const parsed = catalogSchema.safeParse(raw);
  if (!parsed.success) {
    for (const i of parsed.error.issues) issues.push({ severity: 'error', path: zodPath(raw, i.path), message: i.message });
    return { issues };
  }
  const c = parsed.data;
  const err = (path: string, message: string) => issues.push({ severity: 'error', path, message });
  const warn = (path: string, message: string) => issues.push({ severity: 'warning', path, message });

  for (const [g, def] of Object.entries(c.notificationGroups)) {
    if (!def.to?.length && !def.toEnv) warn(`notificationGroups.${g}`, 'has no recipients (to or toEnv)');
    if (def.escalateTo && !c.notificationGroups[def.escalateTo]) err(`notificationGroups.${g}.escalateTo`, `unknown notification group "${def.escalateTo}"`);
  }
  for (const [name, p] of Object.entries(c.authProfiles)) {
    if (p.type === 'oauth2' && !p.tokenUrl && !p.tokenUrlEnv) err(`authProfiles.${name}`, 'oauth2 profile needs tokenUrl or tokenUrlEnv');
  }

  const ruleIds = new Set<string>();
  for (const rule of c.routingRules) {
    const at = `routingRules[${rule.id}]`;
    if (ruleIds.has(rule.id)) err(`${at}.id`, `duplicate routing rule id "${rule.id}"`);
    ruleIds.add(rule.id);
    for (const g of [...rule.notify, ...rule.escalateTo]) if (!c.notificationGroups[g]) err(at, `unknown contact point "${g}"`);
    if (!rule.notify.length && !rule.escalateTo.length) warn(at, 'rule notifies nobody');
  }

  const ids = new Set<string>();
  const identities = new Map<string, string>();
  for (const check of c.checks) {
    const at = `checks[${check.id}]`;
    if (ids.has(check.id)) err(`${at}.id`, `duplicate check id "${check.id}"`);
    ids.add(check.id);

    const env = check.environment ?? c.environment;
    const identity = `${check.service}|${check.operation}|${env}|${check.cluster}`.toLowerCase();
    if (check.enabled) {
      const prev = identities.get(identity);
      if (prev) err(at, `duplicate identity (service, operation, environment, cluster) also used by "${prev}"`);
      identities.set(identity, check.id);
    }

    if (check.notifyGroup && !c.notificationGroups[check.notifyGroup]) err(`${at}.notifyGroup`, `unknown contact point "${check.notifyGroup}"`);
    if (check.enabled && !check.notifyGroup && !check.notifyOwner && !c.routingRules.some((r) => r.enabled && r.notify.length && ruleMatches(r, check))) {
      warn(at, 'no contact point, owner or routing rule will be emailed for this monitor');
    }
    if (!c.owners[check.owner]) warn(`${at}.owner`, `owner "${check.owner}" has no contact entry in owners; only the group will be notified`);
    if (check.auth && !c.authProfiles[check.auth]) err(`${at}.auth`, `unknown auth profile "${check.auth}"`);
    if (!check.enabled && !check.disabledReason) err(`${at}.disabledReason`, 'disabled checks must state why (disabledReason)');

    if (check.enabled) {
      if (check.importance === 'unassigned') err(`${at}.importance`, 'enabled checks need an importance (critical, high, medium, low); inventory tags do not imply one');
      if (!check.request) err(`${at}.request`, 'enabled checks need a request');
      if (!check.expect) err(`${at}.expect`, 'enabled checks need an expect block');
      if (!check.urlEnv && !check.baseUrl) err(`${at}.urlEnv`, 'enabled checks need a URL (baseUrl) or the name of an environment variable holding it (urlEnv)');
    }
    if (check.urlEnv && check.baseUrl) err(`${at}.baseUrl`, 'set either urlEnv or baseUrl, not both');

    const r = check.request;
    if (r) {
      if (r.type === 'graphql') {
        if (r.method !== 'POST') err(`${at}.request.method`, 'GraphQL checks must use POST');
        if (!r.query) err(`${at}.request.query`, 'GraphQL checks need a named query');
        else {
          const g = checkGraphQL(r.query);
          if (g) err(`${at}.request.query`, g);
        }
        if (r.body !== undefined) err(`${at}.request.body`, 'GraphQL checks build their body from query/variables; remove body');
      } else {
        if (r.query || r.variables || r.operationName) err(`${at}.request.query`, 'query/variables/operationName are only for GraphQL checks (use params for query-string values)');
        if (r.method === 'POST' && !r.reviewed) err(`${at}.request.reviewed`, 'REST POST checks require an explicit review record (by, date, note) confirming the operation is read-only or a dry run');
        if (r.method !== 'POST' && r.body !== undefined) err(`${at}.request.body`, `${r.method} checks cannot send a body`);
      }
      for (const h of Object.keys(r.headers ?? {})) {
        if (SECRET_HEADER.test(h)) err(`${at}.request.headers.${h}`, 'credentials must come from an authProfile, never literal headers');
      }
    }

    const policy = resolvePolicy(c, check);
    if (policy) {
      if (policy.intervalMs < MIN_INTERVAL_MS || policy.intervalMs > MAX_INTERVAL_MS) err(`${at}.schedule.interval`, `interval must be between 5s and 1d (got ${policy.intervalMs}ms)`);
      if (check.timeoutMs >= policy.intervalMs) err(`${at}.timeoutMs`, `timeout (${check.timeoutMs}ms) must be shorter than the interval (${policy.intervalMs}ms)`);
      if (policy.repeatMs !== null && policy.repeatMs < 60_000) err(`${at}.policy.repeat`, 'repeat must be at least 1m');
    }
    if (check.latencyBudgetMs > check.timeoutMs) err(`${at}.latencyBudgetMs`, 'latency budget cannot exceed the timeout');
    if (check.retry && check.retry.attempts > 0 && policy && check.timeoutMs * (check.retry.attempts + 1) + check.retry.backoffMs * check.retry.attempts >= policy.intervalMs / 2) {
      err(`${at}.retry`, 'retries must finish within half the interval');
    }
    if (check.schedule?.offset !== undefined && policy && parseDuration(check.schedule.offset) >= policy.intervalMs) err(`${at}.schedule.offset`, 'offset must be smaller than the interval');
    if (check.tags.length && check.importance === 'unassigned' && check.enabled) {
      err(`${at}.tags`, 'tags such as Required are preserved but do not assign a priority');
    }
  }
  const hasErrors = issues.some((i) => i.severity === 'error');
  return { catalog: hasErrors ? undefined : c, issues };
}

// ---------------------------------------------------------------- resolution

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

export function hostAllowed(hostname: string, allowed: string[]): boolean {
  const h = hostname.toLowerCase();
  return allowed.some((a) => {
    const p = a.toLowerCase();
    return p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p;
  });
}

/** Returns null if the URL may be contacted, or a sanitized reason. */
export function urlPolicyError(u: URL, mode: Mode, allowedHosts: string[], hostCeiling?: string[]): string | null {
  const loop = isLoopbackHost(u.hostname);
  if (hostCeiling?.length && !(loop && mode === 'local') && !hostAllowed(u.hostname, hostCeiling)) return `host ${u.hostname} is outside the platform allowlist (PULSE_HOST_ALLOWLIST)`;
  if (u.username || u.password) return 'URL must not embed credentials';
  if (mode === 'local' && !loop) return `local demo mode only contacts loopback targets; host ${u.hostname} refused`;
  if (u.protocol === 'http:' && !(loop && mode === 'local')) return 'plain HTTP is only allowed for loopback demo targets; use https';
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return `unsupported protocol ${u.protocol}`;
  if (!loop && !hostAllowed(u.hostname, allowedHosts)) return `host ${u.hostname} is not in network.allowedHosts`;
  if (loop && mode !== 'local' && !hostAllowed(u.hostname, allowedHosts)) return `host ${u.hostname} is not in network.allowedHosts`;
  return null;
}

function offsetFor(id: string, intervalMs: number): number {
  const h = parseInt(createHash('sha1').update(id).digest('hex').slice(0, 8), 16);
  return Math.floor((h % intervalMs) / 1000) * 1000;
}

export function expectedSummary(check: CheckInput): string {
  const e = check.expect;
  if (!e) return 'n/a';
  const parts = [`HTTP ${e.status.join('/')}`];
  if (e.contentType) parts.push(`content-type ${e.contentType}`);
  if (check.request?.type === 'graphql' && e.noGraphQLErrors !== false) parts.push('no GraphQL errors');
  for (const a of e.assertions) {
    if (a.equals !== undefined) parts.push(`${a.path} equals ${JSON.stringify(a.equals)}`);
    if (a.oneOf) parts.push(`${a.path} one of ${JSON.stringify(a.oneOf)}`);
    if (a.exists !== undefined) parts.push(`${a.path} ${a.exists ? 'exists' : 'absent'}`);
    if (a.nonEmpty) parts.push(`${a.path} non-empty`);
    if (a.type) parts.push(`${a.path} is ${a.type}`);
  }
  parts.push(`within ${check.latencyBudgetMs}ms budget`);
  return parts.join('; ');
}

export interface ResolveOptions {
  secretsDir?: string;
  /** Platform-level outer limit for hosts; the editable allowlist can only narrow it. */
  hostCeiling?: string[];
}

export function resolveCatalog(c: CatalogInput, env: NodeJS.ProcessEnv, mode: Mode, opts: ResolveOptions = {}): RuntimeCatalog {
  const issues: ValidationIssue[] = [];
  const allowedHosts = c.network.allowedHosts;
  const tokenUrlError = (profile: AuthProfile): string | null => {
    if (profile.type !== 'oauth2') return null;
    const raw = profile.tokenUrl ?? (profile.tokenUrlEnv ? env[profile.tokenUrlEnv] : undefined);
    if (!raw) return `token URL ${profile.tokenUrlEnv ?? ''} is not set`;
    try {
      return urlPolicyError(new URL(raw), mode, allowedHosts, opts.hostCeiling);
    } catch {
      return 'token URL is not a valid URL';
    }
  };

  const checks: ResolvedCheck[] = c.checks.map((check) => {
    const at = `checks[${check.id}]`;
    const policy = resolvePolicy(c, check) ?? { ...resolvePolicy(c, { ...check, importance: 'low' })! };
    let url: string | undefined;
    let shown = '(unresolved)';
    let configError: string | undefined;
    if (check.enabled) {
      const rawUrl = check.urlEnv ? env[check.urlEnv] : check.baseUrl;
      if (!rawUrl) configError = `URL variable ${check.urlEnv} is not set (no fallback is applied)`;
      else {
        try {
          const u = new URL(rawUrl);
          if (u.search || u.hash) configError = 'configured URL must not contain a query string or fragment; use request.params';
          const path = check.request?.path ?? '';
          u.pathname = (u.pathname.replace(/\/$/, '') + path) || '/';
          u.search = '';
          u.hash = '';
          shown = displayUrl(u);
          configError ??= urlPolicyError(u, mode, allowedHosts, opts.hostCeiling) ?? undefined;
          url = configError ? undefined : u.toString();
        } catch {
          configError = `${check.urlEnv ?? 'URL'} is not a valid URL`;
        }
      }
      const profile = check.auth ? c.authProfiles[check.auth] : undefined;
      if (!configError && profile) {
        const t = tokenUrlError(profile);
        if (t) configError = `auth profile ${check.auth}: ${t}`;
        if (profile.type === 'basic' && url && new URL(url).protocol !== 'https:' && mode !== 'local') configError = 'Basic auth requires TLS';
        const names =
          profile.type === 'apiKey' || profile.type === 'bearer'
            ? [profile.secretEnv]
            : profile.type === 'basic'
              ? [profile.usernameEnv, profile.passwordEnv]
              : profile.type === 'oauth2'
                ? [profile.clientIdEnv, profile.clientSecretEnv]
                : [];
        for (const n of names) {
          if (!secretPresent(n, env, opts.secretsDir)) issues.push({ severity: 'warning', path: `${at}.auth`, message: `secret ${n} is not available; the check will report MISSING_SECRET` });
        }
      }
      if (configError) issues.push({ severity: 'warning', path: at, message: `check will not run: ${configError}` });
    }
    const { request, expect, environment, policy: _p, schedule, ...rest } = check;
    return {
      ...rest,
      environment: environment ?? c.environment,
      request: request ?? { type: 'rest', method: 'GET' },
      expect: expect ?? { status: [200], assertions: [] },
      policy,
      offsetMs: schedule?.offset !== undefined ? parseDuration(schedule.offset) : offsetFor(check.id, policy.intervalMs),
      url,
      displayUrl: shown,
      configError: check.enabled ? configError : undefined,
      expectedSummary: expectedSummary(check),
    };
  });

  const revisionId = createHash('sha256')
    .update(JSON.stringify(c))
    .update(JSON.stringify(checks.map((k) => [k.id, k.displayUrl, k.configError ?? ''])))
    .digest('hex')
    .slice(0, 12);

  return {
    revisionId,
    environment: c.environment,
    mode,
    checks,
    byId: new Map(checks.map((k) => [k.id, k])),
    authProfiles: c.authProfiles,
    owners: c.owners,
    notificationGroups: c.notificationGroups,
    routingRules: [...c.routingRules].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)),
    network: {
      allowedHosts,
      maxResponseBytes: c.network.maxResponseBytes ?? 262_144,
      maxConcurrency: c.network.maxConcurrency ?? 8,
      perHostConcurrency: c.network.perHostConcurrency ?? 2,
    },
    issues,
  };
}

/** Full pipeline used at startup and by the validation command. Sends no requests. */
export function loadRuntimeCatalog(catalogPath: string, overlayPath: string | undefined, env: NodeJS.ProcessEnv, mode: Mode, opts: ResolveOptions = {}): RuntimeCatalog {
  const { raw, issues } = readCatalogSource(catalogPath, overlayPath);
  if (issues.some((i) => i.severity === 'error')) throw new CatalogError(issues);
  const v = validateCatalog(raw);
  if (!v.catalog) throw new CatalogError([...issues, ...v.issues]);
  const rc = resolveCatalog(v.catalog, env, mode, opts);
  rc.issues.unshift(...issues, ...v.issues);
  return rc;
}

export function estimateDailyRecords(rc: RuntimeCatalog): { checks: number; resultsPerDay: number } {
  const enabled = rc.checks.filter((c) => c.enabled && !c.configError);
  return { checks: enabled.length, resultsPerDay: Math.round(enabled.reduce((n, c) => n + 86_400_000 / c.policy.intervalMs, 0)) };
}

/** True when a routing rule's matchers all accept the check (an empty matcher accepts everything). */
export function ruleMatches(rule: RoutingRule, check: Pick<CheckInput, 'importance' | 'scope' | 'service' | 'cluster' | 'tags'>): boolean {
  const m = rule.match;
  if (m.importance?.length && !m.importance.includes(check.importance as Importance)) return false;
  if (m.scope?.length && !m.scope.includes(check.scope)) return false;
  if (m.services?.length && !m.services.includes(check.service)) return false;
  if (m.clusters?.length && !m.clusters.includes(check.cluster)) return false;
  if (m.tags?.length && !m.tags.some((t) => (check.tags ?? []).includes(t))) return false;
  return true;
}

export { importanceLevels };
