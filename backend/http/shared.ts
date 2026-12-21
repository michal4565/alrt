import express, { type NextFunction, type Request, type Response } from 'express';
import { type ResolvedCheck, type RuntimeCatalog } from '../config/catalog.js';
import type { Settings } from '../config/settings.js';
import type { Db } from '../db/db.js';
import type { IncidentService } from '../engine/incidents.js';
import { routeFor, type Actor } from '../engine/support.js';
import type { Metrics } from '../metrics.js';
import { type MockServer } from '../mock/mockServer.js';
import type { NotificationWorker } from '../notify/worker.js';
import { type ProbeDeps } from '../probe/probe.js';
import type { Scheduler } from '../scheduler/scheduler.js';
import type { Clock } from '../util/clock.js';
import type { Logger } from '../util/log.js';
import { hasRole, type Role } from '../middleware/auth.js';
import type { MailSettings } from '../notify/mailSettings.js';
import type { UserStore } from '../auth/users.js';
import type { Directory } from '../auth/ldap.js';
import type { ConfigApi } from '../controllers/management.js';
import type { DatabaseSync } from '../db/sync.js';
export interface ApiContext {
  settings: Settings;
  env: NodeJS.ProcessEnv;
  db: Db;
  clock: Clock;
  catalog: () => RuntimeCatalog;
  incidents: IncidentService;
  worker: NotificationWorker;
  scheduler: Scheduler;
  metrics: Metrics;
  probe: ProbeDeps;
  log: Logger;
  mock?: MockServer;
  uiDir?: string;
  config: ConfigApi;
  mail: { settings: MailSettings; apply: () => Promise<string[]> };
  users: UserStore;
  directory: Directory;
  sync?: DatabaseSync;
}

declare module 'express-serve-static-core' {
  interface Request {
    actor?: Actor;
    correlationId: string;
  }
}

export type Need = (role: Role) => express.RequestHandler;

/** snake_case row -> camelCase JSON with ISO-8601 UTC timestamps. */
export function toApi(row: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    const key = k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    if ((/(^|_)at$|_before$|_until$/.test(k) || k === 'hour_start') && typeof v === 'number') out[key] = new Date(v).toISOString();
    else if (['target_groups', 'recipients', 'notified_groups', 'selector', 'detail', 'diagnostics'].includes(k) && typeof v === 'string' && /^[[{]/.test(v)) {
      try {
        out[key] = JSON.parse(v);
      } catch {
        out[key] = v;
      }
    } else out[key] = v;
  }
  return out;
}

/**
 * Response evidence (headers, body excerpt, remote address) is shown to operators and admins only.
 * Viewers keep the timings and status, so they still see what kind of failure it was.
 */
export function gateEvidence(req: Request, rows: Record<string, unknown>[]): void {
  const full = hasRole(req.actor, 'operator');
  for (const r of rows) {
    if (typeof r.diagnostics !== 'string') continue;
    if (full) continue;
    try {
      const d = JSON.parse(r.diagnostics) as { timings?: unknown; stage?: unknown; errno?: unknown; response?: { status?: unknown; statusText?: unknown; bytes?: unknown } };
      r.diagnostics = JSON.stringify({
        v: 1,
        restricted: true,
        stage: d.stage,
        timings: d.timings,
        errno: d.errno,
        response: d.response ? { status: d.response.status, statusText: d.response.statusText, bytes: d.response.bytes, headers: [], format: 'omitted', truncated: false } : undefined,
      });
    } catch {
      r.diagnostics = null;
    }
  }
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

export function num(v: unknown, d: number, min: number, max: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : d;
}

export function time(v: unknown, d: number): number {
  if (typeof v !== 'string' || !v) return d;
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new HttpError(400, 'invalid timestamp (use ISO-8601)');
  return t;
}

export function publicCheck(c: ResolvedCheck, rc?: RuntimeCatalog) {
  const route = rc ? routeFor(rc, c) : null;
  return {
    id: c.id,
    service: c.service,
    operation: c.operation,
    description: c.description ?? null,
    configKey: c.configKey ?? null,
    environment: c.environment,
    cluster: c.cluster,
    scope: c.scope,
    owner: c.owner,
    consumers: c.consumers,
    importance: c.importance,
    verifies: c.verifies,
    tags: c.tags,
    notifyGroup: c.notifyGroup ?? null,
    notifyOwner: c.notifyOwner !== false,
    notify: route?.notify ?? [],
    escalateTo: route?.escalate ?? [],
    routingRules: route?.rules ?? [],
    urlSource: c.urlEnv ? `env:${c.urlEnv}` : 'literal',
    enabled: c.enabled,
    disabledReason: c.disabledReason ?? null,
    configError: c.configError ?? null,
    runbook: c.runbook ?? null,
    usageKey: c.usageKey ?? null,
    target: c.displayUrl,
    requestType: c.request.type,
    method: c.request.method,
    authProfile: c.auth ?? null,
    intervalMs: c.policy.intervalMs,
    timeoutMs: c.timeoutMs,
    latencyBudgetMs: c.latencyBudgetMs,
    policy: c.policy,
    expected: c.expectedSummary,
  };
}
