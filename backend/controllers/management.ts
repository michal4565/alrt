import type { RequestHandler } from 'express';
import type { Request } from 'express';
import YAML from 'yaml';
import { DEFAULT_POLICIES, resolveCatalog, validateCatalog, CatalogError } from '../config/catalog.js';
import { importanceLevels } from '../config/schema.js';
import { ENTITY_KINDS, type ApplyResult, type ConfigOp, type ConfigStore, type Entity, type EntityKind } from '../config/store.js';
import type { IncidentRow } from '../engine/incidents.js';
import { audit, routeFor, type Actor } from '../engine/support.js';
import { runProbe } from '../probe/probe.js';
import { sanitizeText } from '../util/sanitize.js';
import { hasRole } from '../middleware/auth.js';
import { HttpError, num, publicCheck, time, toApi, wrap, type ApiContext } from '../http/shared.js';

export interface ConfigApi {
  store: ConfigStore;
  apply(actor: Actor, ops: ConfigOp[], opts?: { note?: string; dryRun?: boolean }): Promise<ApplyResult>;
  import(actor: Actor, def: Record<string, unknown>, opts?: { replace?: boolean; dryRun?: boolean; note?: string }): Promise<ApplyResult>;
}

const DAY = 86_400_000;

function kindOf(v: string): EntityKind {
  if (!(ENTITY_KINDS as readonly string[]).includes(v)) throw new HttpError(404, `unknown configuration kind "${v}"`);
  return v as EntityKind;
}

/** Viewers see how many addresses a contact point or owner has, not the addresses themselves. */
function maskEntity(e: Entity, actor: Actor | undefined): Entity {
  if (hasRole(actor, 'operator') || (e.kind !== 'contact' && e.kind !== 'owner')) return e;
  const b = { ...e.body };
  for (const k of ['to', 'email']) if (Array.isArray(b[k])) b[k] = (b[k] as string[]).map(() => 'hidden');
  return { ...e, body: b };
}

function entityJson(e: Entity) {
  return {
    kind: e.kind,
    id: e.id,
    version: e.version,
    body: e.body,
    createdAt: new Date(e.createdAt).toISOString(),
    createdBy: e.createdBy,
    updatedAt: new Date(e.updatedAt).toISOString(),
    updatedBy: e.updatedBy,
    deletedAt: e.deletedAt ? new Date(e.deletedAt).toISOString() : null,
    deletedBy: e.deletedBy,
  };
}

function resultJson(r: ApplyResult) {
  return {
    revisionId: r.catalog.revisionId,
    changes: r.changes.map((c) => ({ kind: c.kind, id: c.id, action: c.action, version: c.version })),
    warnings: r.issues.filter((i) => i.severity === 'warning'),
  };
}

export function createManagementController(ctx: ApiContext) {
  const { db, clock } = ctx;
  const cfg = ctx.config;
  const testsByActor = new Map<string, number[]>();
  const auditReq = (req: Request, action: string, target: string | null, detail: Record<string, unknown>) => audit(db, clock.now(), req.actor!, action, target, detail, req.correlationId);

  // ------------------------------------------------------------------ form metadata
  const metadata : RequestHandler = function metadata(req, res) {
    const cat = ctx.catalog();
    res.json({
      importance: importanceLevels,
      scopes: ['internal', 'external'],
      verifies: ['health-endpoint', 'read-operation', 'dry-run', 'end-to-end'],
      authTypes: ['none', 'apiKey', 'bearer', 'basic', 'oauth2'],
      methods: { rest: ['GET', 'HEAD', 'POST'], graphql: ['POST'] },
      assertionOps: ['equals', 'oneOf', 'exists', 'nonEmpty', 'type'],
      defaultPolicies: DEFAULT_POLICIES,
      allowedHosts: cat.network.allowedHosts,
      hostCeiling: ctx.settings.hostCeiling,
      environment: cat.environment,
      mode: ctx.settings.mode,
      mockBaseUrl: ctx.settings.mode === 'local' && ctx.mock ? `http://127.0.0.1:${ctx.mock.port}` : null,
      canOperate: hasRole(req.actor, 'operator'),
      canAdmin: hasRole(req.actor, 'admin'),
    });
  };

  // ------------------------------------------------------------------ export / import (before /config/:kind)
  const exportCatalog = wrap(async function exportCatalog(req, res) {
    const yaml = await cfg.store.exportYaml();
    await auditReq(req, 'config.export', null, {});
    res.setHeader('content-disposition', `attachment; filename="orion-pulse-${ctx.catalog().environment}-config.yaml"`);
    res.type('application/yaml').send(yaml);
  });

  const importCatalog = wrap(async function importCatalog(req, res) {
    const b = req.body ?? {};
    let def: unknown;
    try {
      def = typeof b.yaml === 'string' ? YAML.parse(b.yaml) : b.definition;
    } catch (e) {
      throw new HttpError(400, `YAML could not be parsed: ${sanitizeText((e as Error).message.split('\n')[0], 200)}`);
    }
    if (!def || typeof def !== 'object' || Array.isArray(def)) throw new HttpError(400, 'provide yaml (text) or definition (object)');
    const result = await cfg.import(req.actor!, def as Record<string, unknown>, { replace: b.replace === true, dryRun: b.dryRun === true, note: typeof b.note === 'string' ? sanitizeText(b.note, 300) : undefined });
    res.json({ ...resultJson(result), dryRun: b.dryRun === true });
  });

  const validate = wrap(async function validate(req, res) {
    const ops = Array.isArray(req.body?.ops) ? (req.body.ops as ConfigOp[]) : [];
    if (!ops.length) throw new HttpError(400, 'ops must be a non-empty array');
    const result = await cfg.apply(req.actor!, ops, { dryRun: true });
    res.json({ valid: true, ...resultJson(result) });
  });

  const history = wrap(async function history(req, res) {
    const q = req.query as Record<string, string | undefined>;
    const items = await cfg.store.history({ kind: q.kind, id: q.id, limit: num(q.limit, 100, 1, 500), offset: num(q.offset, 0, 0, 1_000_000) });
    const operator = hasRole(req.actor, 'operator');
    res.json({
      items: items.map((h) => ({
        id: h.id,
        at: new Date(Number(h.at)).toISOString(),
        actor: h.actor,
        kind: h.kind,
        entityId: h.entity_id,
        action: h.action,
        version: Number(h.version),
        note: h.note,
        revisionId: h.revision_id,
        body: operator || (h.kind !== 'contact' && h.kind !== 'owner') ? h.body : null,
      })),
    });
  });

  // ------------------------------------------------------------------ generic configuration entities
  const listEntities = wrap(async function listEntities(req, res) {
    const kind = kindOf(String(req.params.kind));
    const items = await cfg.store.list(kind, req.query.deleted === 'true');
    res.json({ items: items.map((e) => entityJson(maskEntity(e, req.actor))) });
  });

  const getEntity = wrap(async function getEntity(req, res) {
    const kind = kindOf(String(req.params.kind));
    const e = await cfg.store.get(kind, String(req.params.id));
    if (!e) throw new HttpError(404, `${kind} "${req.params.id}" does not exist`);
    res.json({ entity: entityJson(maskEntity(e, req.actor)) });
  });

  const putEntity = wrap(async function putEntity(req, res) {
    const kind = kindOf(String(req.params.kind));
    const id = String(req.params.id);
    const b = req.body ?? {};
    const ifVersion = b.ifVersion === undefined || b.ifVersion === null ? undefined : Number(b.ifVersion);
    const result = await cfg.apply(req.actor!, [{ kind, id, action: 'put', body: b.body, ifVersion }], { note: typeof b.note === 'string' ? sanitizeText(b.note, 300) : undefined, dryRun: b.dryRun === true });
    const e = await cfg.store.get(kind, id);
    res.status(result.changes.some((c) => c.action === 'create') && !b.dryRun ? 201 : 200).json({ ...resultJson(result), dryRun: b.dryRun === true, entity: e ? entityJson(e) : null });
  });

  const deleteEntity = wrap(async function deleteEntity(req, res) {
    const kind = kindOf(String(req.params.kind));
    const q = req.query as Record<string, string | undefined>;
    const ifVersion = q.ifVersion ? Number(q.ifVersion) : undefined;
    const note = q.note ? sanitizeText(q.note, 300) : undefined;
    const result = await cfg.apply(req.actor!, [{ kind, id: String(req.params.id), action: 'delete', ifVersion }], { note });
    res.json(resultJson(result));
  });

  // ------------------------------------------------------------------ operator shortcuts on monitors
  async function patchMonitor(req: Request, id: string, patch: (body: Record<string, unknown>) => void, note: string) {
    const e = await cfg.store.get('monitor', id);
    if (!e || e.deletedAt) throw new HttpError(404, 'unknown monitor');
    const body = structuredClone(e.body);
    patch(body);
    return cfg.apply(req.actor!, [{ kind: 'monitor', id, action: 'put', body, ifVersion: req.body?.ifVersion !== undefined ? Number(req.body.ifVersion) : undefined }], { note });
  }

  const setEnabled = wrap(async function setEnabled(req, res) {
    const enabled = req.body?.enabled === true;
    const reason = sanitizeText(String(req.body?.reason ?? ''), 300).trim();
    if (!enabled && reason.length < 5) throw new HttpError(400, 'a reason (at least 5 characters) is required to disable monitoring');
    const result = await patchMonitor(req, String(req.params.id), (b) => {
      b.enabled = enabled;
      if (enabled) delete b.disabledReason;
      else b.disabledReason = reason;
    }, enabled ? `monitoring enabled${reason ? `: ${reason}` : ''}` : `monitoring disabled: ${reason}`);
    res.json(resultJson(result));
  });

  const setIntervalPolicy = wrap(async function setIntervalPolicy(req, res) {
    const interval = req.body?.interval;
    if (interval !== null && (typeof interval !== 'string' || !/^\d+(s|m|h|d)$/.test(interval))) throw new HttpError(400, 'interval must look like 30s, 5m, 1h, or null for the importance default');
    const result = await patchMonitor(req, String(req.params.id), (b) => {
      const sched = { ...((b.schedule as Record<string, unknown>) ?? {}) };
      if (interval === null) delete sched.interval;
      else sched.interval = interval;
      if (Object.keys(sched).length) b.schedule = sched;
      else delete b.schedule;
    }, interval === null ? 'interval reset to importance default' : `interval set to ${interval}`);
    res.json(resultJson(result));
  });

  /** Runs an unsaved monitor definition once and returns the result. Nothing is stored. */
  const testMonitor = wrap(async function testMonitor(req, res) {
    const now = clock.now();
    const recent = (testsByActor.get(req.actor!.id) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= 10) throw new HttpError(429, 'test limit reached (10 per minute)');
    testsByActor.set(req.actor!.id, [...recent, now]);
    const raw = req.body?.monitor;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'monitor must be an object');
    const def = await cfg.store.definition();
    const id = typeof raw.id === 'string' && raw.id ? raw.id : 'unsaved-monitor';
    const candidate = { ...raw, id, enabled: true, disabledReason: undefined };
    const checks = (def.checks as Record<string, unknown>[]).filter((c) => c.id !== id);
    // The test copy must not collide with the identity of another monitor; it is never saved.
    def.checks = [...checks.filter((c) => !(c.service === candidate.service && c.operation === candidate.operation && c.cluster === candidate.cluster)), candidate];
    const v = validateCatalog(def);
    if (!v.catalog) {
      const mine = v.issues.filter((i) => i.severity === 'error' && (i.path.startsWith(`checks[${id}]`) || !i.path.startsWith('checks[')));
      throw new CatalogError(mine.length ? mine : v.issues);
    }
    const rc = resolveCatalog(v.catalog, ctx.env, ctx.settings.mode, { secretsDir: ctx.settings.secretsDir, hostCeiling: ctx.settings.hostCeiling });
    const check = rc.byId.get(id)!;
    if (check.configError) {
      res.json({ ran: false, outcome: 'error', reasonCode: 'CONFIG', detail: check.configError, target: check.displayUrl });
      return;
    }
    const result = await runProbe(check, { ...ctx.probe, catalog: rc, evidence: 'always' }, req.correlationId);
    await auditReq(req, 'monitor.test', id, { outcome: result.outcome, reason: result.reasonCode });
    res.json({
      ran: true,
      target: check.displayUrl,
      outcome: result.outcome,
      reasonCode: result.reasonCode,
      reasonClass: result.reasonClass,
      httpStatus: result.httpStatus,
      durationMs: result.durationMs,
      detail: result.detail,
      observed: result.observed,
      expected: check.expectedSummary,
      route: routeFor(rc, check),
      diagnostics: result.diagnostics ?? null,
    });
  });

  // ------------------------------------------------------------------ incident lifecycle and review
  const closeIncident = wrap(async function closeIncident(req, res) {
    const reason = sanitizeText(String(req.body?.reason ?? ''), 300).trim();
    if (reason.length < 5) throw new HttpError(400, 'a reason (at least 5 characters) is required to close an incident');
    const inc = await ctx.incidents.close(String(req.params.id), req.actor!, reason, clock.now());
    if (!inc) throw new HttpError(409, 'incident is not open');
    res.json(toApi(inc));
  });

  const addNote = wrap(async function addNote(req, res) {
    const text = sanitizeText(String(req.body?.text ?? ''), 2000).trim();
    if (!text) throw new HttpError(400, 'text is required');
    if (!(await ctx.incidents.addNote(String(req.params.id), req.actor!, text, clock.now()))) throw new HttpError(404, 'unknown incident');
    res.status(201).json({ added: true });
  });

  const reviewIncident = wrap(async function reviewIncident(req, res) {
    const b = req.body ?? {};
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
    const inc = await ctx.incidents.review(String(req.params.id), req.actor!, { rootCause: str(b.rootCause), resolution: str(b.resolution), fixedBy: str(b.fixedBy) }, clock.now());
    if (!inc) throw new HttpError(404, 'unknown incident');
    res.json(toApi(inc));
  });

  // ------------------------------------------------------------------ uptime bars
  const uptime = wrap(async function uptime(req, res) {
    const now = clock.now();
    const hours = num(req.query.hours, 24, 1, 24 * 90);
    const buckets = num(req.query.buckets, 48, 6, 120);
    const minutes = num(req.query.minutes, hours * 60, 1, 90 * 1440);
    const size = Math.ceil((minutes * 60_000) / buckets);
    const from = now - size * buckets;
    const rows = await db.all<{ check_id: string; b: number; ok: number; slow: number; fail: number; err: number; maint: number; duration: number }>(
      `SELECT check_id, ((scheduled_at - ?) / ?)::int AS b,
         COUNT(*) FILTER (WHERE outcome = 'ok' AND in_maintenance = 0) AS ok,
         COUNT(*) FILTER (WHERE outcome = 'slow' AND in_maintenance = 0) AS slow,
         COUNT(*) FILTER (WHERE outcome = 'fail' AND in_maintenance = 0) AS fail,
         COUNT(*) FILTER (WHERE outcome = 'error') AS err,
         COUNT(*) FILTER (WHERE in_maintenance = 1) AS maint,
         SUM(duration_ms) FILTER (WHERE outcome IN ('ok', 'slow') AND in_maintenance = 0) AS duration
       FROM check_results WHERE kind = 'scheduled' AND scheduled_at >= ? AND scheduled_at < ?
       GROUP BY check_id, b`,
      [from, size, from, now],
    );
    const out: Record<string, { s: string; a: number | null; completed: number; valid: number; durationMs: number }[]> = {};
    for (const c of ctx.catalog().checks) out[c.id] = Array.from({ length: buckets }, () => ({ s: 'none', a: null, completed: 0, valid: 0, durationMs: 0 }));
    for (const r of rows) {
      const arr = out[r.check_id];
      const i = Number(r.b);
      if (!arr || i < 0 || i >= buckets) continue;
      const [ok, slow, fail, err, maint] = [r.ok, r.slow, r.fail, r.err, r.maint].map(Number);
      const done = ok + slow + fail;
      const s = fail && !ok && !slow ? 'down' : fail ? 'partial' : slow ? 'slow' : ok ? 'ok' : maint ? 'maintenance' : err ? 'error' : 'none';
      arr[i] = { s, a: done ? (ok + slow) / done : null, completed: done, valid: ok + slow, durationMs: Number(r.duration) };
    }
    res.json({ from: new Date(from).toISOString(), to: new Date(now).toISOString(), bucketMs: size, buckets: out });
  });

  // ------------------------------------------------------------------ reports
  const reports = wrap(async function reports(req, res) {
    const now = clock.now();
    const q = req.query as Record<string, string | undefined>;
    const to = Math.min(time(q.to, now), now);
    const from = time(q.from, to - 7 * DAY);
    if (from >= to) throw new HttpError(400, 'from must be before to');
    if (to - from > 366 * DAY) throw new HttpError(400, 'reports cover at most 366 days');
    const rawCutoff = now - ctx.settings.retention.resultsDays * DAY;
    const rawFrom = Math.max(from, rawCutoff);
    const cat = ctx.catalog();

    type Agg = { completed: number; valid: number; slow: number; fail: number; errors: number; p95: number | null; avg: number | null };
    const agg = new Map<string, Agg>();
    if (rawFrom < to) {
      const rows = await db.all<Record<string, number | string | null>>(
        `SELECT check_id,
           COUNT(*) FILTER (WHERE outcome IN ('ok','slow','fail') AND in_maintenance = 0) AS completed,
           COUNT(*) FILTER (WHERE outcome IN ('ok','slow') AND in_maintenance = 0) AS valid,
           COUNT(*) FILTER (WHERE outcome = 'slow' AND in_maintenance = 0) AS slow,
           COUNT(*) FILTER (WHERE outcome = 'fail' AND in_maintenance = 0) AS fail,
           COUNT(*) FILTER (WHERE outcome = 'error') AS errors,
           percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE outcome IN ('ok','slow')) AS p95,
           AVG(duration_ms) FILTER (WHERE outcome IN ('ok','slow')) AS avg
         FROM check_results WHERE kind = 'scheduled' AND scheduled_at >= ? AND scheduled_at < ? GROUP BY check_id`,
        [rawFrom, to],
      );
      for (const r of rows) {
        agg.set(String(r.check_id), {
          completed: Number(r.completed),
          valid: Number(r.valid),
          slow: Number(r.slow),
          fail: Number(r.fail),
          errors: Number(r.errors),
          p95: r.p95 == null ? null : Math.round(Number(r.p95)),
          avg: r.avg == null ? null : Math.round(Number(r.avg)),
        });
      }
    }
    if (from < rawCutoff) {
      const rows = await db.all<Record<string, number | string>>(
        'SELECT check_id, SUM(completed) AS completed, SUM(valid) AS valid, SUM(slow) AS slow, SUM(failed) AS fail, SUM(errors) AS errors FROM hourly_aggregates WHERE hour_start >= ? AND hour_start < ? GROUP BY check_id',
        [from, Math.min(rawCutoff, to)],
      );
      for (const r of rows) {
        const a = agg.get(String(r.check_id)) ?? { completed: 0, valid: 0, slow: 0, fail: 0, errors: 0, p95: null, avg: null };
        a.completed += Number(r.completed);
        a.valid += Number(r.valid);
        a.slow += Number(r.slow);
        a.fail += Number(r.fail);
        a.errors += Number(r.errors);
        agg.set(String(r.check_id), a);
      }
    }

    const incidents = await db.all<IncidentRow & { resolution: string | null; resolved_by: string | null }>(
      'SELECT * FROM incidents WHERE opened_at < ? AND (resolved_at IS NULL OR resolved_at >= ?) ORDER BY opened_at',
      [to, from],
    );
    const overlap = (a: number, b: number) => Math.max(0, Math.min(b, to) - Math.max(a, from));
    const per = new Map<string, { incidents: number; downtimeMs: number; degradedMs: number; ackMs: number[]; repairMs: number[] }>();
    for (const i of incidents) {
      const p = per.get(i.check_id) ?? { incidents: 0, downtimeMs: 0, degradedMs: 0, ackMs: [], repairMs: [] };
      if (i.opened_at >= from) p.incidents++;
      const span = overlap(i.first_failure_at, i.resolved_at ?? now);
      if (i.kind === 'down') p.downtimeMs += span;
      else p.degradedMs += span;
      if (i.acknowledged_at) p.ackMs.push(i.acknowledged_at - i.opened_at);
      if (i.resolved_at && i.state === 'resolved') p.repairMs.push(i.resolved_at - i.first_failure_at);
      per.set(i.check_id, p);
    }
    const mean = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

    const ids = new Set([...cat.checks.map((c) => c.id), ...agg.keys(), ...per.keys()]);
    const monitors = [...ids].map((id) => {
      const c = cat.byId.get(id);
      const inc0 = incidents.find((i) => i.check_id === id);
      const a = agg.get(id);
      const p = per.get(id);
      return {
        id,
        service: c?.service ?? inc0?.service ?? id,
        operation: c?.operation ?? inc0?.operation ?? '',
        importance: c?.importance ?? inc0?.importance ?? 'unassigned',
        scope: c?.scope ?? inc0?.scope ?? null,
        cluster: c?.cluster ?? inc0?.cluster ?? '',
        owner: c?.owner ?? inc0?.owner ?? '',
        enabled: c?.enabled ?? false,
        deleted: !c,
        checks: a?.completed ?? 0,
        failed: a?.fail ?? 0,
        slow: a?.slow ?? 0,
        notVerified: a?.errors ?? 0,
        availability: a && a.completed ? a.valid / a.completed : null,
        p95Ms: a?.p95 ?? null,
        avgMs: a?.avg ?? null,
        incidents: p?.incidents ?? 0,
        downtimeMs: p?.downtimeMs ?? 0,
        degradedMs: p?.degradedMs ?? 0,
        mttaMs: p ? mean(p.ackMs) : null,
        mttrMs: p ? mean(p.repairMs) : null,
      };
    });

    const group = (key: 'importance' | 'scope') => {
      const m = new Map<string, { checks: number; valid: number; incidents: number; downtimeMs: number }>();
      for (const x of monitors) {
        const k = String(x[key] ?? 'unknown');
        const g = m.get(k) ?? { checks: 0, valid: 0, incidents: 0, downtimeMs: 0 };
        const a = agg.get(x.id);
        g.checks += a?.completed ?? 0;
        g.valid += a?.valid ?? 0;
        g.incidents += x.incidents;
        g.downtimeMs += x.downtimeMs;
        m.set(k, g);
      }
      return [...m].map(([k, g]) => ({ key: k, availability: g.checks ? g.valid / g.checks : null, incidents: g.incidents, downtimeMs: g.downtimeMs, checks: g.checks }));
    };

    let dateFormat: Intl.DateTimeFormat;
    try {
      dateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: q.zone || 'UTC' });
    } catch {
      throw new HttpError(400, 'Unknown report time zone');
    }
    const daily = await db.all<{ d: string; completed: number; valid: number }>(
      `SELECT to_char(to_timestamp(scheduled_at / 1000.0) AT TIME ZONE ?, 'YYYY-MM-DD') AS d,
         COUNT(*) FILTER (WHERE outcome IN ('ok','slow','fail') AND in_maintenance = 0) AS completed,
         COUNT(*) FILTER (WHERE outcome IN ('ok','slow') AND in_maintenance = 0) AS valid
       FROM check_results WHERE kind = 'scheduled' AND scheduled_at >= ? AND scheduled_at < ? GROUP BY d ORDER BY d`,
      [dateFormat.resolvedOptions().timeZone, rawFrom, to],
    );
    const openedByDay = new Map<string, number>();
    for (const i of incidents) if (i.opened_at >= from) openedByDay.set(dateFormat.format(Number(i.opened_at)), (openedByDay.get(dateFormat.format(Number(i.opened_at))) ?? 0) + 1);

    const jobs = await db.all<{ event: string; state: string; target_groups: string; recipients: string }>('SELECT event, state, target_groups, recipients FROM notification_jobs WHERE created_at >= ? AND created_at < ?', [from, to]);
    const byContact = new Map<string, { sent: number; failed: number }>();
    for (const j of jobs) {
      for (const g of JSON.parse(j.target_groups) as string[]) {
        const e = byContact.get(g) ?? { sent: 0, failed: 0 };
        if (j.state === 'accepted') e.sent++;
        else if (['failed', 'exhausted', 'blocked'].includes(j.state)) e.failed++;
        byContact.set(g, e);
      }
    }
    const totals = monitors.reduce(
      (t, m) => {
        const a = agg.get(m.id);
        t.checks += a?.completed ?? 0;
        t.valid += a?.valid ?? 0;
        t.incidents += m.incidents;
        t.downtimeMs += m.downtimeMs;
        return t;
      },
      { checks: 0, valid: 0, incidents: 0, downtimeMs: 0 },
    );
    const acks = incidents.filter((i) => i.acknowledged_at && i.opened_at >= from).map((i) => i.acknowledged_at! - i.opened_at);
    const repairs = incidents.filter((i) => i.state === 'resolved' && i.resolved_at && i.opened_at >= from).map((i) => i.resolved_at! - i.first_failure_at);
    res.json({
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      environment: cat.environment,
      generatedAt: new Date(now).toISOString(),
      totals: {
        availability: totals.checks ? totals.valid / totals.checks : null,
        checks: totals.checks,
        incidents: totals.incidents,
        downtimeMs: totals.downtimeMs,
        mttaMs: mean(acks),
        mttrMs: mean(repairs),
        notificationsSent: jobs.filter((j) => j.state === 'accepted').length,
        notificationsFailed: jobs.filter((j) => ['failed', 'exhausted', 'blocked'].includes(j.state)).length,
      },
      byImportance: group('importance'),
      byScope: group('scope'),
      daily: daily.map((d) => ({ day: d.d, availability: Number(d.completed) ? Number(d.valid) / Number(d.completed) : null, incidents: openedByDay.get(d.d) ?? 0 })),
      monitors,
      notificationsByContact: [...byContact].map(([target, v]) => ({ target, ...v })),
      incidents: incidents.map((i) => ({
        id: i.id,
        checkId: i.check_id,
        service: i.service,
        operation: i.operation,
        importance: i.importance,
        state: i.state,
        kind: i.kind,
        openedAt: new Date(i.opened_at).toISOString(),
        resolvedAt: i.resolved_at ? new Date(i.resolved_at).toISOString() : null,
        acknowledgedBy: i.acknowledged_by,
        resolvedBy: i.resolved_by,
        fixedBy: i.fixed_by,
        rootCause: i.root_cause,
        reasonCode: i.reason_code,
      })),
    });
  });

  // ------------------------------------------------------------------ monitor detail additions
  const definition = wrap(async function definition(req, res) {
    const e = await cfg.store.get('monitor', String(req.params.id));
    if (!e) throw new HttpError(404, 'unknown monitor');
    const c = ctx.catalog().byId.get(e.id);
    res.json({ entity: entityJson(e), check: c ? publicCheck(c, ctx.catalog()) : null, history: (await cfg.store.history({ kind: 'monitor', id: e.id, limit: 50 })).map((h) => ({ ...h, at: new Date(Number(h.at)).toISOString() })) });
  });

  return { metadata, exportCatalog, importCatalog, validate, history, listEntities, getEntity, putEntity, deleteEntity, setEnabled, setIntervalPolicy, testMonitor, closeIncident, addNote, reviewIncident, uptime, reports, definition };
}
