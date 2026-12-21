import type { Request, Response } from 'express';
import type { Db } from '../db/db.js';
import { HttpError, wrap, type ApiContext } from '../http/shared.js';
import { hasRole } from '../middleware/auth.js';
import { newId } from '../engine/support.js';
import { sanitizeText } from '../util/sanitize.js';

const DAY = 86_400_000;
/** A page left open longer than this without another click counts as this long. */
export const MAX_VIEW_MS = 30 * 60_000;

/** Where a report was read from, and how current it is. */
type Source = { source: 'database' | 'local'; note: string | null };

export type ReportKind = 'users' | 'user-apis' | 'apis' | 'work';
export const REPORT_KINDS: Record<ReportKind, { title: string; admin: boolean }> = {
  users: { title: 'People: time spent and activity', admin: true },
  'user-apis': { title: 'People: time spent per API', admin: true },
  apis: { title: 'API history', admin: false },
  work: { title: 'Incident work log', admin: false },
};

/** Duration of each page view: until the next view, sign-out, the session's last request, or 30 minutes. */
const viewMs = (now: number) =>
  `GREATEST(0, COALESCE(ua.ended_at, LEAST(ua.at + ${MAX_VIEW_MS}, GREATEST(ua.at, COALESCE(s.last_seen_at, ua.at)), ${now})) - ua.at)`;

/**
 * Report queries. They run unchanged on the database server (full history) and on the local store
 * (what this machine still keeps).
 */
export async function runReport(db: Db, kind: ReportKind, from: number, to: number, now: number, names: (id: string) => string): Promise<Record<string, unknown>[]> {
  const min = (ms: unknown) => Math.round(Number(ms ?? 0) / 6000) / 10;
  const iso = (v: unknown) => (v == null ? null : new Date(Number(v)).toISOString());
  if (kind === 'users') {
    const rows = await db.all<Record<string, unknown>>(
      `WITH a AS (
         SELECT ua.username, ua.target_kind, ua.target, ${viewMs(now)} AS ms
         FROM user_activity ua LEFT JOIN sessions s ON s.id = ua.session_id
         WHERE ua.at >= ? AND ua.at < ?),
       t AS (SELECT username, SUM(ms) AS ms, COUNT(*) AS views FROM a GROUP BY username),
       apis AS (
         SELECT username, string_agg(target || ' (' || round(ms / 60000.0)::int || ' min)', ', ' ORDER BY ms DESC) AS top
         FROM (SELECT username, target, SUM(ms) AS ms, row_number() OVER (PARTITION BY username ORDER BY SUM(ms) DESC) AS n
               FROM a WHERE target_kind = 'monitor' AND target IS NOT NULL GROUP BY username, target) x
         WHERE n <= 5 GROUP BY username),
       si AS (SELECT u.username, COUNT(*) AS n FROM sessions se JOIN users u ON u.id = se.user_id WHERE se.created_at >= ? AND se.created_at < ? GROUP BY u.username),
       ac AS (SELECT actor AS username, COUNT(*) AS n FROM audit_events WHERE at >= ? AND at < ? GROUP BY actor),
       who AS (SELECT username FROM t UNION SELECT username FROM si UNION SELECT username FROM ac)
       SELECT who.username, u.name, COALESCE(u.role_override, u.role) AS role, COALESCE(si.n, 0) AS sign_ins,
              COALESCE(t.ms, 0) AS ms, COALESCE(t.views, 0) AS views, COALESCE(ac.n, 0) AS actions, apis.top, u.last_seen_at
       FROM who LEFT JOIN users u ON u.username = who.username LEFT JOIN t ON t.username = who.username
       LEFT JOIN si ON si.username = who.username LEFT JOIN ac ON ac.username = who.username LEFT JOIN apis ON apis.username = who.username
       WHERE who.username <> 'system'
       ORDER BY COALESCE(t.ms, 0) DESC, who.username`,
      [from, to, from, to, from, to],
    );
    return rows.map((r) => ({
      user: r.username,
      name: r.name ?? '',
      role: r.role === 'viewer' ? 'Reader' : r.role === 'operator' ? 'Editor' : r.role === 'admin' ? 'Administrator' : (r.role ?? ''),
      signIns: Number(r.sign_ins),
      minutesActive: min(r.ms),
      pagesViewed: Number(r.views),
      changesMade: Number(r.actions),
      apisViewed: r.top ?? '',
      lastSeen: iso(r.last_seen_at),
    }));
  }
  if (kind === 'user-apis') {
    const rows = await db.all<Record<string, unknown>>(
      `SELECT ua.username, ua.target, SUM(${viewMs(now)}) AS ms, COUNT(*) AS views, MIN(ua.at) AS first_at, MAX(ua.at) AS last_at
       FROM user_activity ua LEFT JOIN sessions s ON s.id = ua.session_id
       WHERE ua.at >= ? AND ua.at < ? AND ua.target_kind = 'monitor' AND ua.target IS NOT NULL
       GROUP BY ua.username, ua.target ORDER BY ua.username, ms DESC`,
      [from, to],
    );
    return rows.map((r) => ({ user: r.username, api: r.target, apiName: names(String(r.target)), minutes: min(r.ms), views: Number(r.views), firstViewed: iso(r.first_at), lastViewed: iso(r.last_at) }));
  }
  if (kind === 'apis') {
    const rows = await db.all<Record<string, unknown>>(
      `WITH r AS (
         SELECT check_id,
           COUNT(*) FILTER (WHERE outcome IN ('ok','slow','fail') AND in_maintenance = 0) AS completed,
           COUNT(*) FILTER (WHERE outcome IN ('ok','slow') AND in_maintenance = 0) AS good,
           COUNT(*) FILTER (WHERE outcome = 'slow' AND in_maintenance = 0) AS slow,
           COUNT(*) FILTER (WHERE outcome = 'fail' AND in_maintenance = 0) AS failed,
           COUNT(*) FILTER (WHERE outcome = 'error') AS errors,
           AVG(duration_ms) FILTER (WHERE outcome IN ('ok','slow')) AS avg_ms,
           percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE outcome IN ('ok','slow')) AS p95_ms,
           MAX(scheduled_at) FILTER (WHERE outcome = 'fail') AS last_failure
         FROM check_results WHERE kind = 'scheduled' AND scheduled_at >= ? AND scheduled_at < ? GROUP BY check_id),
       i AS (
         SELECT check_id, COUNT(*) AS incidents, COUNT(*) FILTER (WHERE state = 'open') AS open,
           SUM(COALESCE(resolved_at, ?) - opened_at) AS down_ms
         FROM incidents WHERE opened_at >= ? AND opened_at < ? GROUP BY check_id),
       n AS (
         SELECT x.check_id, COUNT(*) AS notes FROM incident_events e JOIN incidents x ON x.id = e.incident_id
         WHERE e.type = 'note' AND e.at >= ? AND e.at < ? GROUP BY x.check_id),
       ids AS (SELECT check_id FROM r UNION SELECT check_id FROM i)
       SELECT ids.check_id, r.completed, r.good, r.slow, r.failed, r.errors, r.avg_ms, r.p95_ms, r.last_failure,
              i.incidents, i.open, i.down_ms, n.notes
       FROM ids LEFT JOIN r ON r.check_id = ids.check_id LEFT JOIN i ON i.check_id = ids.check_id LEFT JOIN n ON n.check_id = ids.check_id
       ORDER BY ids.check_id`,
      [from, to, Math.min(now, to), from, to, from, to],
    );
    return rows.map((r) => {
      const completed = Number(r.completed ?? 0);
      return {
        api: r.check_id,
        apiName: names(String(r.check_id)),
        checks: completed,
        passed: Number(r.good ?? 0),
        slow: Number(r.slow ?? 0),
        failed: Number(r.failed ?? 0),
        couldNotCheck: Number(r.errors ?? 0),
        availabilityPercent: completed ? Math.round((Number(r.good ?? 0) / completed) * 100_000) / 1000 : null,
        averageMs: r.avg_ms == null ? null : Math.round(Number(r.avg_ms)),
        p95Ms: r.p95_ms == null ? null : Math.round(Number(r.p95_ms)),
        incidents: Number(r.incidents ?? 0),
        stillOpen: Number(r.open ?? 0),
        minutesDown: min(r.down_ms),
        workNotes: Number(r.notes ?? 0),
        lastFailure: iso(r.last_failure),
      };
    });
  }
  // work: what was done about each incident
  const rows = await db.all<Record<string, unknown>>(
    `SELECT x.id, x.check_id, x.service, x.operation, x.importance, x.state, x.opened_at, x.resolved_at,
            x.acknowledged_by, x.acknowledged_at, x.resolved_by, x.fixed_by, x.root_cause, x.resolution, x.review_by,
            (SELECT string_agg(to_char(to_timestamp(e.at / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC ' || COALESCE(e.actor, 'unknown') || ': ' || COALESCE(e.detail, ''), ' | ' ORDER BY e.at)
               FROM incident_events e WHERE e.incident_id = x.id AND e.type IN ('note','acknowledged','closed')) AS notes,
            (SELECT COUNT(*) FROM incident_events e WHERE e.incident_id = x.id AND e.type = 'note') AS note_count
     FROM incidents x WHERE x.opened_at >= ? AND x.opened_at < ? ORDER BY x.opened_at DESC`,
    [from, to],
  );
  return rows.map((r) => ({
    incident: r.id,
    api: r.check_id,
    apiName: `${r.service} – ${r.operation}`,
    importance: r.importance,
    state: r.state,
    opened: iso(r.opened_at),
    resolved: iso(r.resolved_at),
    minutesOpen: min((r.resolved_at == null ? Math.min(now, to) : Number(r.resolved_at)) - Number(r.opened_at)),
    acknowledgedBy: r.acknowledged_by ?? '',
    resolvedBy: r.resolved_by ?? '',
    fixedBy: r.fixed_by ?? '',
    rootCause: r.root_cause ?? '',
    resolution: r.resolution ?? '',
    reviewedBy: r.review_by ?? '',
    noteCount: Number(r.note_count ?? 0),
    notes: r.notes ?? '',
  }));
}

/** CSV with spreadsheet formula injection neutralised. */
export function toCsv(rows: Record<string, unknown>[]): string {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  const cell = (v: unknown) => {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n') + '\r\n';
}

const PAGES = new Set(['overview', 'operations', 'monitors', 'incidents', 'alerting', 'reports', 'settings', 'access', 'monitor', 'incident', 'monitor-edit', 'monitor-new']);

export function createRecordsController(ctx: ApiContext) {
  const { db, clock } = ctx;

  /** The dashboard reports each page the person opens, and when the tab is hidden. */
  const activity = wrap(async function activity(req: Request, res: Response) {
    const actor = req.actor!;
    const b = (req.body ?? {}) as { page?: unknown; targetKind?: unknown; target?: unknown; away?: unknown };
    const now = clock.now();
    const session = actor.session ?? null;
    const page = typeof b.page === 'string' && PAGES.has(b.page) ? b.page : 'other';
    const targetKind = b.targetKind === 'monitor' || b.targetKind === 'incident' ? b.targetKind : null;
    const target = targetKind && typeof b.target === 'string' ? sanitizeText(b.target, 120) : null;
    await db.tx(async (t) => {
      const open = await t.get<{ id: string; page: string; target: string | null }>(
        'SELECT id, page, target FROM user_activity WHERE username = ? AND session_id IS NOT DISTINCT FROM ? AND ended_at IS NULL ORDER BY at DESC LIMIT 1',
        [actor.id, session],
      );
      if (b.away !== true && open && open.page === page && open.target === target) return; // same page, nothing new
      await t.run('UPDATE user_activity SET ended_at = LEAST(?, at + ?) WHERE username = ? AND session_id IS NOT DISTINCT FROM ? AND ended_at IS NULL', [now, MAX_VIEW_MS, actor.id, session]);
      if (b.away === true) return;
      await t.run('INSERT INTO user_activity (id, at, username, role, session_id, page, target_kind, target) VALUES (?,?,?,?,?,?,?,?)', [newId(), now, actor.id, actor.role, session, page, targetKind, target]);
    });
    res.status(204).end();
  });

  const syncStatus = wrap(async function syncStatus(_req: Request, res: Response) {
    res.json(await statusOf(ctx));
  });

  const syncNow = wrap(async function syncNow(_req: Request, res: Response) {
    if (!ctx.sync?.enabled) throw new HttpError(409, 'the database is off (PULSE_DATABASE=off): data stays on this machine');
    await ctx.sync.run('manual');
    res.json(await statusOf(ctx));
  });

  const retryStuck = wrap(async function retryStuck(_req: Request, res: Response) {
    const n = (await ctx.sync?.retryStuck()) ?? 0;
    res.json({ requeued: n, ...(await statusOf(ctx)) });
  });

  const report = wrap(async function report(req: Request, res: Response) {
    const kind = req.params.kind as ReportKind;
    const meta = REPORT_KINDS[kind];
    if (!meta) throw new HttpError(404, 'unknown report');
    if (meta.admin && !hasRole(req.actor, 'admin')) throw new HttpError(403, 'requires admin role');
    const q = req.query as Record<string, string | undefined>;
    const now = clock.now();
    const parse = (v: string | undefined, d: number) => {
      if (!v) return d;
      const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
      if (!Number.isFinite(n)) throw new HttpError(400, `invalid date: ${sanitizeText(v, 40)}`);
      return n;
    };
    const to = Math.min(parse(q.to, now), now);
    const from = parse(q.from, to - 30 * DAY);
    if (from >= to) throw new HttpError(400, 'from must be before to');
    if (to - from > 3 * 366 * DAY) throw new HttpError(400, 'a report covers at most three years');
    const cat = ctx.catalog();
    const names = (id: string) => {
      const c = cat.byId.get(id);
      return c ? `${c.service} – ${c.operation}` : '(deleted monitor)';
    };
    const want = q.source === 'local' ? 'local' : 'database';
    let rows: Record<string, unknown>[] | null = null;
    let src: Source = { source: 'local', note: null };
    if (want === 'database' && ctx.sync?.enabled) {
      try {
        rows = await ctx.sync.withServer((server) => runReport(server, kind, from, to, now, names));
        const st = await ctx.sync.status();
        src = { source: 'database', note: st.pending ? `${st.pending} recent change(s) on this machine are not in the database yet; they are copied within ${Math.round(st.intervalSeconds / 60) || 1} minute(s).` : null };
      } catch (e) {
        src = { source: 'local', note: `The database could not be reached (${sanitizeText((e as Error).message, 160)}), so this report comes from this machine, which keeps ${ctx.settings.retention.resultsDays} days of raw checks.` };
      }
    } else if (want === 'database') {
      src = { source: 'local', note: 'The database is off, so this report comes from this machine only.' };
    }
    rows ??= await runReport(db, kind, from, to, now, names);
    if (q.format === 'csv') {
      const day = (n: number) => new Date(n).toISOString().slice(0, 10);
      res.setHeader('content-type', 'text/csv; charset=utf-8');
      res.setHeader('content-disposition', `attachment; filename="orion-pulse-${kind}-${day(from)}-to-${day(to)}.csv"`);
      res.send('\uFEFF' + toCsv(rows));
      return;
    }
    res.json({ kind, title: meta.title, from: new Date(from).toISOString(), to: new Date(to).toISOString(), ...src, rows });
  });

  return { activity, syncStatus, syncNow, retryStuck, report };
}

async function statusOf(ctx: ApiContext) {
  const local = { store: ctx.settings.embeddedDbDir };
  if (!ctx.sync) return { ...local, enabled: false, target: null, intervalSeconds: Math.round(ctx.settings.sync.intervalMs / 1000), online: null, pending: 0, stuck: 0, oldestPendingAt: null, lastAttemptAt: null, lastSuccessAt: null, lastCopied: 0, totalCopied: 0, lastError: null, restorePending: false, running: false };
  return { ...local, ...(await ctx.sync.status()) };
}
