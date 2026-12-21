import { incidentFacts } from '../engine/incidentFacts.js';
import type { createCheckViews } from './checkViews.js';
import { join } from 'node:path';
import { estimateDailyRecords } from '../config/catalog.js';
import type { IncidentRow, StateRow } from '../engine/incidents.js';
import { audit, newId, type Selector } from '../engine/support.js';
import { runProbe } from '../probe/probe.js';
import { windowStats } from '../stats/stats.js';
import { csvCell, sanitizeText } from '../util/sanitize.js';
import { hasRole } from '../middleware/auth.js';
import { HttpError, num, publicCheck, time, toApi, wrap, gateEvidence, type ApiContext } from '../http/shared.js';
const DAY = 86_400_000;

export function createMonitoringController(ctx: ApiContext, checkViews: ReturnType<typeof createCheckViews>) {
  const { db, settings, clock } = ctx;
  const manualByActor = new Map<string, number[]>();

  const me = wrap(async function me(req, res) {
    const u = settings.auth.mode === 'local' ? undefined : await ctx.users.byUsername(req.actor!.id);
    res.json({
      actor: req.actor!.id,
      role: req.actor!.role,
      mode: settings.mode,
      authMode: settings.auth.mode,
      name: u?.name ?? null,
      email: u?.email ?? null,
      lastLoginAt: u?.last_login_at ? new Date(Number(u.last_login_at)).toISOString() : null,
      demoControls: settings.demoControls,
    });
  });

  const summary = wrap(async function summary(_req, res) {
    const now = clock.now();
    const cat = ctx.catalog();
    const checks = await checkViews(now);
    const counts: Record<string, number> = {};
    for (const c of checks) counts[c.status] = (counts[c.status] ?? 0) + 1;
    const rank: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
    const incidents = (await db.all<IncidentRow>("SELECT * FROM incidents WHERE state = 'open'")).sort(
      (a, b) => rank[a.importance] - rank[b.importance] || a.opened_at - b.opened_at,
    );
    const failedJobs = await db.all("SELECT id, incident_id, event, state, attempts, last_error, transport, created_at, updated_at, subject FROM notification_jobs WHERE state IN ('failed','exhausted','blocked') ORDER BY created_at DESC LIMIT 50");
    const pending = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notification_jobs WHERE state IN ('pending','sending')");
    const day = await db.get<{ sent: number; failed: number }>(
      "SELECT COUNT(*) FILTER (WHERE state = 'accepted') AS sent, COUNT(*) FILTER (WHERE state IN ('failed','exhausted','blocked')) AS failed FROM notification_jobs WHERE created_at >= ?",
      [now - DAY],
    );
    const faults = await db.all('SELECT * FROM monitoring_faults WHERE resolved_at IS NULL ORDER BY opened_at DESC');
    const hb = await db.get<{ v: string }>("SELECT v FROM kv WHERE k = 'scheduler_heartbeat'");
    const heartbeat = hb ? Number(hb.v) : null;
    res.json({
      serverTime: new Date(now).toISOString(),
      timeZone: settings.timeZone,
      environment: cat.environment,
      mode: settings.mode,
      revisionId: cat.revisionId,
      scheduler: { heartbeatAt: heartbeat ? new Date(heartbeat).toISOString() : null, healthy: heartbeat != null && now - heartbeat < 30_000, leaderHere: ctx.scheduler.leader },
      counts,
      activeIncidents: incidents.map((i) => ({ ...toApi(i), consumers: cat.byId.get(i.check_id)?.consumers ?? [], verifies: cat.byId.get(i.check_id)?.verifies ?? null })),
      staleChecks: checks.filter((c) => c.stale).map((c) => ({ id: c.id, service: c.service, cluster: c.cluster, lastResultAt: c.lastResultAt, intervalMs: c.intervalMs })),
      failedNotifications: failedJobs.map(toApi),
      pendingNotifications: Number(pending?.n ?? 0),
      notifications24h: { sent: Number(day?.sent ?? 0), failed: Number(day?.failed ?? 0) },
      monitoringFaults: faults.map(toApi),
    });
  });

  const listChecks = wrap(async function listChecks(req, res) {
    const q = req.query as Record<string, string | undefined>;
    let list = await checkViews(clock.now());
    const eq = (field: keyof (typeof list)[number], v?: string) => {
      if (v) list = list.filter((c) => String(c[field]) === v);
    };
    eq('environment', q.environment);
    eq('cluster', q.cluster);
    eq('owner', q.owner);
    eq('importance', q.importance);
    eq('status', q.status);
    eq('scope', q.scope);
    if (q.consumer) list = list.filter((c) => c.consumers.includes(q.consumer!));
    res.json({ items: list });
  });

  const getCheck = wrap(async function getCheck(req, res) {
    const id = String(req.params.id);
    const check = ctx.catalog().byId.get(id);
    if (!check) throw new HttpError(404, 'unknown check');
    const now = clock.now();
    const view = (await checkViews(now)).find((c) => c.id === check.id)!;
    const st = await db.get<StateRow>('SELECT * FROM check_state WHERE check_id = ?', [check.id]);
    const rawMs = settings.retention.resultsDays * DAY;
    const windows: Record<string, unknown> = {};
    for (const [k, ms] of [['1h', 3_600_000], ['24h', DAY], ['7d', 7 * DAY], ['30d', 30 * DAY]] as const) {
      windows[k] = await windowStats(db, check, now - ms, now, st?.first_seen_at ?? null, rawMs);
    }
    const series = await db.all<{ scheduled_at: number; duration_ms: number; outcome: string }>(
      "SELECT scheduled_at, duration_ms, outcome FROM check_results WHERE check_id = ? AND kind = 'scheduled' AND scheduled_at >= ? ORDER BY scheduled_at",
      [check.id, now - DAY],
    );
    const incidents = await db.all('SELECT * FROM incidents WHERE check_id = ? ORDER BY opened_at DESC LIMIT 25', [check.id]);
    const revisions = await db.all('SELECT id, loaded_at, environment FROM config_revisions ORDER BY loaded_at DESC LIMIT 5');
    res.json({
      check: view,
      windows,
      latencySeries: series.map((s) => ({ t: new Date(s.scheduled_at).toISOString(), ms: s.duration_ms, outcome: s.outcome })),
      incidents: incidents.map(toApi),
      revisionId: ctx.catalog().revisionId,
      revisions: revisions.map(toApi),
    });
  });

  const results = wrap(async function results(req, res) {
    const q = req.query as Record<string, string | undefined>;
    const now = clock.now();
    const limit = num(q.limit, 100, 1, 500);
    const before = time(q.before, now + 1);
    const kind = q.kind === 'manual' ? 'manual' : 'scheduled';
    const rows = await db.all(
      'SELECT id, check_id, kind, scheduled_at, started_at, duration_ms, outcome, http_status, reason_code, reason_class, detail, observed, attempts, in_maintenance, correlation_id, revision_id, actor, diagnostics FROM check_results WHERE check_id = ? AND kind = ? AND scheduled_at < ? ORDER BY scheduled_at DESC LIMIT ?',
      [String(req.params.id), kind, before, limit],
    );
    gateEvidence(req, rows);
    const gaps = await db.all('SELECT from_at, to_at, missed, reason FROM schedule_gaps WHERE check_id = ? ORDER BY from_at DESC LIMIT 50', [String(req.params.id)]);
    const last = rows[rows.length - 1] as { scheduled_at: number } | undefined;
    res.json({ items: rows.map(toApi), gaps: gaps.map(toApi), nextBefore: rows.length === limit && last ? new Date(last.scheduled_at).toISOString() : null });
  });

  const runCheck = wrap(async function runCheck(req, res) {
    const check = ctx.catalog().byId.get(String(req.params.id));
    if (!check) throw new HttpError(404, 'unknown check');
    if (!check.enabled || check.configError) throw new HttpError(409, 'check is disabled or misconfigured');
    const now = clock.now();
    const st = await db.get<StateRow>('SELECT last_manual_at FROM check_state WHERE check_id = ?', [check.id]);
    if (st?.last_manual_at && now - st.last_manual_at < settings.manualRunCooldownMs) throw new HttpError(429, `manual runs of this check are limited to one per ${settings.manualRunCooldownMs / 1000}s`);
    const recent = (manualByActor.get(req.actor!.id) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= 10) throw new HttpError(429, 'manual run limit reached (10 per minute)');
    manualByActor.set(req.actor!.id, [...recent, now]);
    const result = await runProbe(check, ctx.probe, req.correlationId);
    await ctx.incidents.record({ check, kind: 'manual', scheduledAt: now, startedAt: now, completedAt: clock.now(), result, correlationId: req.correlationId, inMaintenance: false, actor: req.actor!.id });
    await audit(db, now, req.actor!, 'check.manual_run', check.id, { outcome: result.outcome, reason: result.reasonCode }, req.correlationId);
    res.json({ outcome: result.outcome, reasonCode: result.reasonCode, reasonClass: result.reasonClass, httpStatus: result.httpStatus, durationMs: result.durationMs, detail: result.detail, diagnostics: result.diagnostics ?? null, note: 'manual runs are recorded separately and do not affect availability or incidents' });
  });

  // ---- incidents
  const listIncidents = wrap(async function listIncidents(req, res) {
    const q = req.query as Record<string, string | undefined>;
    const where: string[] = [];
    const params: (string | number)[] = [];
    const add = (sql: string, v: string | number | undefined) => {
      if (v !== undefined && v !== '') {
        where.push(sql);
        params.push(v);
      }
    };
    add('state = ?', q.state);
    add('check_id = ?', q.checkId);
    add('environment = ?', q.environment);
    add('cluster = ?', q.cluster);
    add('importance = ?', q.importance);
    add('opened_at >= ?', q.from ? time(q.from, 0) : undefined);
    add('opened_at < ?', q.to ? time(q.to, 0) : undefined);
    const limit = num(q.limit, 50, 1, 200);
    const offset = num(q.offset, 0, 0, 1_000_000);
    const rows = await db.all(`SELECT * FROM incidents ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY opened_at DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
    res.json({ items: rows.map(toApi), limit, offset });
  });

  const getIncident = wrap(async function getIncident(req, res) {
    const id = String(req.params.id);
    const inc = await db.get<IncidentRow>('SELECT * FROM incidents WHERE id = ?', [id]);
    if (!inc) throw new HttpError(404, 'unknown incident');
    const events = await db.all('SELECT * FROM incident_events WHERE incident_id = ? ORDER BY at', [id]);
    const jobs = await db.all('SELECT * FROM notification_jobs WHERE incident_id = ? ORDER BY created_at', [id]);
    const attempts = await db.all('SELECT a.* FROM delivery_attempts a JOIN notification_jobs j ON j.id = a.job_id WHERE j.incident_id = ? ORDER BY a.at', [id]);
    const check = ctx.catalog().byId.get(inc.check_id);
    const results = await db.all(
      "SELECT attempts, scheduled_at, duration_ms, outcome, http_status, reason_code, detail, correlation_id FROM check_results WHERE check_id = ? AND kind = 'scheduled' AND scheduled_at >= ? AND scheduled_at <= ? ORDER BY scheduled_at DESC LIMIT 200",
      [inc.check_id, inc.first_failure_at - 2 * (check?.policy.intervalMs ?? 60_000), inc.resolved_at ?? clock.now()],
    );
    const evidenceSql =
      "SELECT scheduled_at, duration_ms, outcome, http_status, reason_code, reason_class, detail, observed, correlation_id, diagnostics FROM check_results WHERE check_id = ? AND kind = 'scheduled' AND outcome <> 'ok' AND scheduled_at >= ? AND scheduled_at <= ? ORDER BY scheduled_at";
    const evRange = [inc.check_id, inc.first_failure_at, inc.resolved_at ?? clock.now()];
    const firstEv = await db.get<Record<string, unknown>>(`${evidenceSql} LIMIT 1`, evRange);
    const lastEv = await db.get<Record<string, unknown>>(`${evidenceSql.replace('ORDER BY scheduled_at', 'ORDER BY scheduled_at DESC')} LIMIT 1`, evRange);
    const evidence = [firstEv, lastEv].filter((x): x is Record<string, unknown> => !!x);
    gateEvidence(req, evidence);
    res.json({
      facts: await incidentFacts(db,inc,clock.now()),
      incident: toApi(inc),
      evidence: { first: firstEv ? toApi(firstEv) : null, latest: lastEv && lastEv.scheduled_at !== firstEv?.scheduled_at ? toApi(lastEv) : null },
      check: check ? publicCheck(check, ctx.catalog()) : null,
      events: events.map(toApi),
      notifications: jobs.map((j) => {
        const recipients = JSON.parse((j as { recipients: string }).recipients) as string[];
        return { ...toApi(j), recipientCount: recipients.length, recipients: hasRole(req.actor, 'operator') ? recipients : undefined };
      }),
      deliveryAttempts: attempts.map(toApi),
      results: results.map(toApi),
    });
  });

  const acknowledge = wrap(async function acknowledge(req, res) {
    const note = sanitizeText(String(req.body?.note ?? ''), 300);
    const inc = await ctx.incidents.acknowledge(String(req.params.id), req.actor!, note, clock.now());
    if (!inc) throw new HttpError(409, 'incident is not open');
    res.json(toApi(inc));
  });

  // ---- silences and maintenance windows
  const listSuppressions = wrap(async function listSuppressions(req, res) {
    const all = req.query.all === 'true';
    const rows = await db.all(`SELECT * FROM suppressions ${all ? '' : 'WHERE cancelled_at IS NULL AND ends_at > ?'} ORDER BY starts_at DESC LIMIT 200`, all ? [] : [clock.now()]);
    res.json({ items: rows.map(toApi) });
  });

  const createSuppression = wrap(async function createSuppression(req, res) {
    const b = req.body ?? {};
    const kind = b.kind === 'maintenance' ? 'maintenance' : b.kind === 'silence' ? 'silence' : null;
    if (!kind) throw new HttpError(400, 'kind must be silence or maintenance');
    const reason = sanitizeText(String(b.reason ?? ''), 300).trim();
    if (reason.length < 5) throw new HttpError(400, 'reason is required (at least 5 characters)');
    const sel: Selector = {};
    const cat = ctx.catalog();
    if (Array.isArray(b.selector?.checkIds)) {
      sel.checkIds = b.selector.checkIds.map(String).filter((x: string) => cat.byId.has(x));
      if (!sel.checkIds!.length) throw new HttpError(400, 'selector.checkIds contains no known check');
    }
    for (const k of ['environment', 'cluster', 'service', 'owner'] as const) if (typeof b.selector?.[k] === 'string' && b.selector[k]) sel[k] = String(b.selector[k]).slice(0, 80);
    if (!Object.keys(sel).length) throw new HttpError(400, 'selector must name checkIds or environment/cluster/service/owner');
    const now = clock.now();
    const startsAt = b.startsAt ? time(b.startsAt, now) : now;
    const endsAt = b.endsAt ? time(b.endsAt, 0) : startsAt + num(b.durationMinutes, 60, 1, 7 * 24 * 60) * 60_000;
    if (endsAt <= startsAt) throw new HttpError(400, 'end must be after start');
    if (endsAt - startsAt > 7 * DAY) throw new HttpError(400, 'suppressions are limited to 7 days');
    const id = newId();
    await db.run('INSERT INTO suppressions (id, kind, selector, starts_at, ends_at, actor, reason, created_at) VALUES (?,?,?,?,?,?,?,?)', [id, kind, JSON.stringify(sel), startsAt, endsAt, req.actor!.id, reason, now]);
    await audit(db, now, req.actor!, `suppression.create`, id, { kind, selector: sel, startsAt: new Date(startsAt).toISOString(), endsAt: new Date(endsAt).toISOString(), reason }, req.correlationId);
    res.status(201).json(toApi((await db.get('SELECT * FROM suppressions WHERE id = ?', [id]))!));
  });

  const deleteSuppression = wrap(async function deleteSuppression(req, res) {
    const now = clock.now();
    const n = await db.run('UPDATE suppressions SET cancelled_at = ?, cancelled_by = ? WHERE id = ? AND cancelled_at IS NULL', [now, req.actor!.id, String(req.params.id)]);
    if (!n) throw new HttpError(404, 'unknown or already cancelled suppression');
    await audit(db, now, req.actor!, 'suppression.cancel', String(req.params.id), {}, req.correlationId);
    res.json({ cancelled: true });
  });

  // ---- notifications
  const notifications = wrap(async function notifications(req, res) {
    const state = typeof req.query.state === 'string' ? req.query.state : undefined;
    const rows = await db.all(
      `SELECT id, incident_id, event, target_groups, recipients, subject, state, attempts, max_attempts, next_attempt_at, created_at, updated_at, transport, provider_ref, accepted_at, last_error FROM notification_jobs ${state ? 'WHERE state = ?' : ''} ORDER BY created_at DESC LIMIT 200`,
      state ? [state] : [],
    );
    const operator = hasRole(req.actor, 'operator');
    res.json({
      items: rows.map((r) => {
        const recipients = JSON.parse((r as { recipients: string }).recipients) as string[];
        return { ...toApi(r), recipientCount: recipients.length, recipients: operator ? recipients : undefined };
      }),
    });
  });

  const retryNotification = wrap(async function retryNotification(req, res) {
    const now = clock.now();
    if (!(await ctx.worker.retry(String(req.params.id), now))) throw new HttpError(409, 'only failed, exhausted or blocked notifications can be retried');
    await audit(db, now, req.actor!, 'notification.retry', String(req.params.id), {}, req.correlationId);
    res.json({ queued: true });
  });

  const faults = wrap(async function faults(_req, res) {
    res.json({ items: (await db.all('SELECT * FROM monitoring_faults ORDER BY opened_at DESC LIMIT 200')).map(toApi) });
  });

  const config = wrap(async function config(_req, res) {
    const cat = ctx.catalog();
    res.json({
      revisionId: cat.revisionId,
      environment: cat.environment,
      mode: cat.mode,
      allowedHosts: cat.network.allowedHosts,
      issues: cat.issues,
      estimate: estimateDailyRecords(cat),
      notificationGroups: Object.fromEntries(Object.entries(cat.notificationGroups).map(([k, g]) => [k, { escalateTo: g.escalateTo ?? null, description: g.description ?? null }])),
      checks: cat.checks.map((c) => publicCheck(c, cat)),
    });
  });

  const auditLog = wrap(async function auditLog(req, res) {
    const limit = num(req.query.limit, 100, 1, 500);
    const offset = num(req.query.offset, 0, 0, 1_000_000);
    res.json({ items: (await db.all('SELECT * FROM audit_events ORDER BY at DESC LIMIT ? OFFSET ?', [limit, offset])).map(toApi) });
  });

  // ---- CSV export (paginated, sanitized)
  const exportCsv = wrap(async function exportCsv(req, res) {
    const q = req.query as Record<string, string | undefined>;
    const now = clock.now();
    const from = time(q.from, now - 7 * DAY);
    const to = time(q.to, now);
    const pageSize = num(q.pageSize, 5000, 1, 10000);
    const page = num(q.page, 1, 1, 100000);
    let cols: string[];
    let rows: Record<string, unknown>[];
    if (req.params.kind === 'results') {
      cols = ['scheduled_at', 'check_id', 'kind', 'outcome', 'reason_code', 'reason_class', 'http_status', 'duration_ms', 'in_maintenance', 'detail', 'observed', 'correlation_id', 'revision_id'];
      const params: (string | number)[] = [from, to];
      let extra = '';
      if (q.checkId) {
        extra = ' AND check_id = ?';
        params.push(q.checkId);
      }
      rows = await db.all(`SELECT ${cols.join(', ')} FROM check_results WHERE scheduled_at >= ? AND scheduled_at < ?${extra} ORDER BY scheduled_at LIMIT ? OFFSET ?`, [...params, pageSize + 1, (page - 1) * pageSize]);
    } else if (req.params.kind === 'incidents') {
      cols = ['id', 'check_id', 'environment', 'cluster', 'service', 'operation', 'importance', 'kind', 'state', 'first_failure_at', 'opened_at', 'acknowledged_at', 'acknowledged_by', 'resolved_at', 'reason_code', 'reason_class', 'detail', 'failed_checks'];
      rows = await db.all(`SELECT ${cols.join(', ')} FROM incidents WHERE opened_at >= ? AND opened_at < ? ORDER BY opened_at LIMIT ? OFFSET ?`, [from, to, pageSize + 1, (page - 1) * pageSize]);
    } else throw new HttpError(404, 'unknown export');
    const more = rows.length > pageSize;
    rows = rows.slice(0, pageSize);
    const lines = [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(typeof r[c] === 'number' && /_at$/.test(c) ? new Date(r[c] as number).toISOString() : r[c])).join(','))];
    await audit(db, now, req.actor!, 'export.csv', req.params.kind, { from: new Date(from).toISOString(), to: new Date(to).toISOString(), page, rows: rows.length }, req.correlationId);
    if (more) res.setHeader('x-next-page', String(page + 1));
    res.setHeader('content-disposition', `attachment; filename="orion-pulse-${req.params.kind}-p${page}.csv"`);
    res.type('text/csv').send(lines.join('\n') + '\n');
  });

  return { me, summary, listChecks, getCheck, results, runCheck, listIncidents, getIncident, acknowledge, listSuppressions, createSuppression, deleteSuppression, notifications, retryNotification, faults, config, auditLog, exportCsv };
}
