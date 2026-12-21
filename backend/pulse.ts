import { hostname } from 'node:os';
import type { LookupFunction } from 'node:net';
import type { RuntimeCatalog } from './config/catalog.js';
import { ConfigStore, type ApplyResult, type ConfigOp } from './config/store.js';
import type { Settings } from './config/settings.js';
import type { Db } from './db/db.js';
import { migrate } from './db/migrations.js';
import type { DatabaseSync } from './db/sync.js';
import { refreshGauges } from './controllers/operations.js';
import { createApp } from './routes/app.js';
import { IncidentService } from './engine/incidents.js';
import { newId, resolveFault, type Actor } from './engine/support.js';
import { createMetrics } from './metrics.js';
import type { MockServer } from './mock/mockServer.js';
import type { Transport } from './notify/transports.js';
import { fromHeader, MailSettings } from './notify/mailSettings.js';
import { UserStore } from './auth/users.js';
import { Directory, type DirectoryClient } from './auth/ldap.js';
import { NotificationWorker } from './notify/worker.js';
import { TokenCache } from './probe/auth.js';
import { HostLimiter, type ProbeDeps } from './probe/probe.js';
import { Lease } from './scheduler/lease.js';
import { Scheduler } from './scheduler/scheduler.js';
import { Retention } from './stats/retention.js';
import type { Clock } from './util/clock.js';
import { createLogger, type Logger } from './util/log.js';

export interface PulseOptions {
  settings: Settings;
  env: NodeJS.ProcessEnv;
  db: Db;
  clock: Clock;
  /** Catalog definition loaded into the database when its configuration tables are empty. */
  seed: () => Record<string, unknown>;
  log?: Logger;
  transports?: Transport[];
  /** Fake directory client for tests. */
  directoryClient?: () => DirectoryClient;
  mock?: MockServer;
  lookup?: LookupFunction;
  ca?: string[];
  instanceId?: string;
  uiDir?: string;
  /** Background copy to the PostgreSQL server (absent in tests and when PULSE_DATABASE is off). */
  sync?: DatabaseSync;
}

/** Wires the separately testable components: probe, incident engine, worker, scheduler, API. */
export async function createPulse(o: PulseOptions) {
  const log = o.log ?? createLogger({ level: o.settings.logLevel });
  const metrics = createMetrics();
  const instanceId = o.instanceId ?? `${hostname()}-${process.pid}-${newId().slice(0, 8)}`;
  await migrate(o.db, o.clock.now());
  const store = new ConfigStore(o.db, o.env, o.settings.mode, { secretsDir: o.settings.secretsDir, hostCeiling: o.settings.hostCeiling });
  const system: Actor = { id: 'system', role: 'system' };
  let catalog = (await store.isEmpty()) ? await store.seed(o.seed(), system, o.clock.now()) : await store.build();
  for (const i of catalog.issues) log.warn('configuration issue', { severity: i.severity, path: i.path, issue: i.message });
  await o.db.run('INSERT INTO config_revisions (id, loaded_at, environment, check_count, summary) VALUES (?,?,?,?,?) ON CONFLICT (id) DO NOTHING', [
    catalog.revisionId,
    o.clock.now(),
    catalog.environment,
    catalog.checks.length,
    JSON.stringify({ enabled: catalog.checks.filter((c) => c.enabled).length, warnings: catalog.issues.filter((i) => i.severity === 'warning').length }),
  ]);

  const probe: ProbeDeps = {
    catalog,
    env: o.env,
    secretsDir: o.settings.secretsDir,
    ca: o.ca,
    lookup: o.lookup,
    now: () => o.clock.now(),
    tokens: new TokenCache(),
    limiter: new HostLimiter(catalog.network.maxConcurrency, catalog.network.perHostConcurrency),
  };
  const incidents = new IncidentService({
    db: o.db,
    catalog,
    env: o.env,
    log,
    publicUrl: o.settings.publicUrl,
    maxAttempts: o.settings.mail.maxAttempts,
    digest: o.settings.digest,
    timeZone: o.settings.timeZone,
  });
  const worker = new NotificationWorker({
    db: o.db,
    transports: o.transports ?? [],
    from: o.settings.mail.from,
    log,
    hooks: {
      onAccepted: (_j, t) => metrics.mailAccepted.inc({ transport: t }),
      onFailed: (_j, t, exhausted) => metrics.mailFailures.inc({ transport: t, exhausted: String(exhausted) }),
    },
  });
  const retention = new Retention({ db: o.db, log, policy: o.settings.retention, checks: () => catalog.checks });
  const lease = new Lease(o.db, 'scheduler', instanceId, o.settings.leaseTtlMs);
  let lastGauge = 0;
  const scheduler = new Scheduler({
    db: o.db,
    clock: o.clock,
    catalog,
    probe,
    incidents,
    worker,
    lease,
    log,
    metrics,
    gapFaultIntervals: o.settings.gapFaultIntervals,
    housekeeping: async (now) => {
      await retention.maybeRun(now);
      if (now - lastGauge > 15_000) {
        lastGauge = now;
        await refreshGauges({ db: o.db, metrics });
      }
    },
  });
  /**
   * Applies configuration changes and switches the running service to the result: monitors whose
   * interval or offset changed restart on their new grid, and incidents of monitors that were
   * disabled or deleted are closed with the reason recorded.
   */
  async function applyConfig(actor: Actor, ops: ConfigOp[], opts: { note?: string; dryRun?: boolean } = {}): Promise<ApplyResult> {
    const result = await store.apply(actor, ops, o.clock.now(), opts);
    if (!opts.dryRun && result.changes.length) await switchTo(result, actor, opts.note);
    return result;
  }

  async function importConfig(actor: Actor, def: Record<string, unknown>, opts: { replace?: boolean; dryRun?: boolean; note?: string } = {}): Promise<ApplyResult> {
    const result = await store.importDefinition(actor, def, o.clock.now(), opts);
    if (!opts.dryRun && result.changes.length) await switchTo(result, actor, opts.note);
    return result;
  }

  async function switchTo(result: ApplyResult, actor: Actor, note?: string): Promise<void> {
    const prev = catalog;
    catalog = result.catalog;
    incidents.setCatalog(catalog);
    scheduler.setCatalog(catalog);
    const now = o.clock.now();
    for (const c of catalog.checks) {
      const p = prev.byId.get(c.id);
      if (p && (p.policy.intervalMs !== c.policy.intervalMs || p.offsetMs !== c.offsetMs || p.url !== c.url)) {
        await o.db.run('UPDATE check_state SET next_due_at = NULL, deferred_until = NULL, updated_at = ? WHERE check_id = ?', [now, c.id]);
      }
      if (!c.configError) await resolveFault(o.db, 'config_error', c.id, now);
    }
    for (const p of prev.checks) {
      const c = catalog.byId.get(p.id);
      if (c && c.enabled) continue;
      const why = c ? `monitoring disabled by ${actor.id}${c.disabledReason ? `: ${c.disabledReason}` : ''}` : `monitor deleted by ${actor.id}${note ? `: ${note}` : ''}`;
      const open = await o.db.all<{ id: string }>("SELECT id FROM incidents WHERE check_id = ? AND state = 'open'", [p.id]);
      for (const inc of open) await incidents.close(inc.id, actor, why, now);
      for (const kind of ['config_error', 'schedule_gap', 'probe_error']) await resolveFault(o.db, kind, p.id, now);
    }
    log.success('configuration applied', { revision: catalog.revisionId, actor: actor.id, changes: result.changes.length });
  }

  // Email delivery: settings saved in Settings → Email override the environment defaults and apply without a restart.
  const mailSettings = new MailSettings(o.db, o.settings, o.env);
  const applyMail = async (): Promise<string[]> => {
    const { config } = await mailSettings.load();
    worker.setFrom(config.fromAddress, fromHeader(config));
    if (o.transports) return []; // tests inject their own transports
    const built = mailSettings.build(config, { db: o.db, catalog, now: () => o.clock.now(), ca: o.ca });
    worker.setTransports(built.transports);
    for (const e of built.errors) log.error('mail transport unavailable', { problem: e });
    const problems = mailSettings.problems(config);
    for (const p of problems) log.warn('email delivery setting', { problem: p });
    return [...built.errors, ...problems];
  };
  await applyMail();

  const users = new UserStore(o.db, { idleMs: o.settings.auth.idleMinutes * 60_000, absoluteMs: o.settings.auth.sessionHours * 3_600_000 });
  const directory = new Directory(o.settings.auth.ldap, o.env, log, o.settings.secretsDir, o.directoryClient);

  const app = createApp({
    settings: o.settings,
    env: o.env,
    db: o.db,
    clock: o.clock,
    catalog: () => catalog,
    incidents,
    worker,
    scheduler,
    metrics,
    probe,
    log,
    mock: o.mock,
    uiDir: o.uiDir,
    mail: { settings: mailSettings, apply: applyMail },
    users,
    directory,
    config: { store, apply: applyConfig, import: importConfig },
    sync: o.sync,
  });
  return {
    app,
    db: o.db,
    log,
    metrics,
    probe,
    incidents,
    worker,
    scheduler,
    retention,
    lease,
    instanceId,
    store,
    users,
    mailSettings,
    applyMail,
    applyConfig,
    importConfig,
    get catalog() {
      return catalog;
    },
    /** Reloads settings from the store (after it was restored from the database). */
    async reload() {
      const next = await store.build();
      catalog = next;
      incidents.setCatalog(next);
      scheduler.setCatalog(next);
      await applyMail();
      log.success('configuration reloaded', { revision: next.revisionId, checks: next.checks.length });
    },
    setCatalog(c: RuntimeCatalog) {
      catalog = c;
      incidents.setCatalog(c);
      scheduler.setCatalog(c);
    },
    async stop() {
      await scheduler.stop();
    },
  };
}
export type Pulse = Awaited<ReturnType<typeof createPulse>>;
