import { composeAlert } from '../notify/alertText.js';
import type { ResolvedCheck, RuntimeCatalog } from '../config/catalog.js';
import type { Db } from '../db/db.js';
import { digestFor, type IncidentView, type NotifyEvent } from '../notify/templates.js';
import type { ProbeResult } from '../probe/probe.js';
import type { Logger } from '../util/log.js';
import { sanitizeText } from '../util/sanitize.js';
import { zonedClock } from '../util/time.js';
import { evaluate, type OpenKind, type Transition } from './state.js';
import { activeSuppressions, audit, incidentId, newId, resolveFault, resolveTargets, routeFor, suppressionFor, type Actor } from './support.js';

export interface StateRow {
  check_id: string;
  next_due_at: number | null;
  last_slot_at: number | null;
  first_seen_at: number | null;
  last_result_at: number | null;
  last_outcome: string | null;
  last_reason: string | null;
  last_success_at: number | null;
  last_failure_at: number | null;
  streak_started_at: number | null;
  consecutive_failures: number;
  consecutive_slow: number;
  consecutive_ok: number;
  open_incident_id: string | null;
  deferred_until: number | null;
  last_manual_at: number | null;
}

export interface IncidentRow extends IncidentView {
  check_id: string;
  revision_id: string;
  notified_groups: string;
  open_notified: number;
  next_reminder_at: number | null;
  escalate_at: number | null;
  escalated_at: number | null;
  updated_at: number;
  scope: string | null;
  owner: string | null;
  root_cause: string | null;
  fixed_by: string | null;
  review_by: string | null;
  review_at: number | null;
}

export interface RecordInput {
  check: ResolvedCheck;
  kind: 'scheduled' | 'manual';
  scheduledAt: number;
  startedAt: number;
  completedAt: number;
  result: ProbeResult;
  correlationId: string;
  inMaintenance: boolean;
  actor?: string;
}

export interface IncidentDeps {
  db: Db;
  catalog: RuntimeCatalog;
  env: NodeJS.ProcessEnv;
  log: Logger;
  publicUrl: string;
  maxAttempts: number;
  digest: { hour: number; zone: string };
  timeZone: string;
}

export async function ensureState(t: Db, checkId: string, now: number): Promise<StateRow> {
  await t.run('INSERT INTO check_state (check_id, first_seen_at, updated_at) VALUES (?,?,?) ON CONFLICT (check_id) DO NOTHING', [checkId, now, now]);
  return (await t.get<StateRow>('SELECT * FROM check_state WHERE check_id = ?', [checkId]))!;
}

export class IncidentService {
  constructor(private d: IncidentDeps) {}

  setCatalog(c: RuntimeCatalog): void {
    this.d.catalog = c;
  }

  /**
   * Persists one probe result and applies the state machine in a single transaction: the result,
   * counters, incident transition and any notification job commit together or not at all.
   * A duplicate (check, kind, scheduled slot) is ignored, so a second scheduler instance cannot double count.
   */
  async record(input: RecordInput): Promise<{ duplicate: boolean; transition: Transition; incidentId: string | null }> {
    const { check, result: r } = input;
    const now = input.completedAt;
    return this.d.db.tx(async (t) => {
      const inserted = await t.run(
        `INSERT INTO check_results (id, check_id, kind, scheduled_at, started_at, duration_ms, outcome, http_status, reason_code, reason_class, detail, observed, attempts, in_maintenance, correlation_id, revision_id, actor, diagnostics)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (check_id, kind, scheduled_at) DO NOTHING`,
        [
          newId(),
          check.id,
          input.kind,
          input.scheduledAt,
          input.startedAt,
          Math.round(r.durationMs),
          r.outcome,
          r.httpStatus,
          r.reasonCode,
          r.reasonClass,
          sanitizeText(r.detail),
          sanitizeText(r.observed),
          r.attempts,
          input.inMaintenance ? 1 : 0,
          input.correlationId,
          this.d.catalog.revisionId,
          input.actor ?? null,
          r.diagnostics ? JSON.stringify(r.diagnostics) : null,
        ],
      );
      if (!inserted) return { duplicate: true, transition: 'none' as Transition, incidentId: null };
      const st = await ensureState(t, check.id, now);
      if (input.kind === 'manual') {
        await t.run('UPDATE check_state SET last_manual_at = ?, updated_at = ? WHERE check_id = ?', [now, now, check.id]);
        return { duplicate: false, transition: 'none' as Transition, incidentId: null };
      }

      let inc = st.open_incident_id ? await t.get<IncidentRow>('SELECT * FROM incidents WHERE id = ?', [st.open_incident_id]) : undefined;
      if (inc && inc.state !== 'open') inc = undefined;
      const open: OpenKind = inc ? (inc.kind as OpenKind) : null;
      const { counters, transition } = evaluate(
        { failures: st.consecutive_failures, slow: st.consecutive_slow, ok: st.consecutive_ok, streakStartedAt: st.streak_started_at },
        r.outcome,
        check.policy,
        input.scheduledAt,
        open,
      );
      const valid = r.outcome === 'ok' || r.outcome === 'slow';
      await t.run(
        `UPDATE check_state SET last_result_at = ?, last_outcome = ?, last_reason = ?, last_slot_at = ?,
           last_success_at = ?, last_failure_at = ?, streak_started_at = ?,
           consecutive_failures = ?, consecutive_slow = ?, consecutive_ok = ?, updated_at = ?
         WHERE check_id = ?`,
        [
          now,
          r.outcome,
          r.reasonCode,
          input.scheduledAt,
          valid ? input.scheduledAt : st.last_success_at,
          r.outcome === 'fail' ? input.scheduledAt : st.last_failure_at,
          counters.streakStartedAt,
          counters.failures,
          counters.slow,
          counters.ok,
          now,
          check.id,
        ],
      );
      if (r.outcome !== 'error') await resolveFault(t, 'probe_error', check.id, now);

      const sup = suppressionFor(await activeSuppressions(t, now), check);
      let id: string | null = inc?.id ?? null;
      if (transition === 'open-down' || transition === 'open-degraded') {
        id = await this.openIncident(t, check, transition === 'open-down' ? 'down' : 'degraded', input, st, counters.streakStartedAt ?? input.scheduledAt, counters.failures, sup.notify);
      } else if (transition === 'upgrade' && inc) {
        await t.run('UPDATE incidents SET kind = ?, reason_code = ?, reason_class = ?, detail = ?, observed = ?, last_failure_at = ?, failed_checks = failed_checks + 1, updated_at = ? WHERE id = ?', [
          'down',
          r.reasonCode,
          r.reasonClass,
          sanitizeText(r.detail),
          sanitizeText(r.observed),
          input.scheduledAt,
          now,
          inc.id,
        ]);
        await this.event(t, inc.id, now, 'upgraded', null, `degraded -> down after ${counters.failures} consecutive failures (${r.reasonCode})`);
        const fresh = (await t.get<IncidentRow>('SELECT * FROM incidents WHERE id = ?', [inc.id]))!;
        if (fresh.open_notified && sup.notify) await this.enqueue(t, fresh, check, 'upgrade', JSON.parse(fresh.notified_groups), `${inc.id}:upgrade`, now);
      } else if (transition === 'resolve' && inc) {
        await this.resolveIncident(t, inc, check, input.scheduledAt, now);
        id = inc.id;
      } else if (inc && r.outcome === 'fail') {
        await t.run('UPDATE incidents SET last_failure_at = ?, reason_code = ?, reason_class = ?, detail = ?, observed = ?, failed_checks = failed_checks + 1, updated_at = ? WHERE id = ?', [
          input.scheduledAt,
          r.reasonCode,
          r.reasonClass,
          sanitizeText(r.detail),
          sanitizeText(r.observed),
          now,
          inc.id,
        ]);
      }
      if (transition !== 'none') this.d.log.info('incident transition', { checkId: check.id, incidentId: id, transition, correlationId: input.correlationId, revision: this.d.catalog.revisionId });
      return { duplicate: false, transition, incidentId: id };
    });
  }

  private async event(t: Db, incident: string, at: number, type: string, actor: string | null, detail: string): Promise<void> {
    await t.run('INSERT INTO incident_events (id, incident_id, at, type, actor, detail) VALUES (?,?,?,?,?,?)', [newId(), incident, at, type, actor, sanitizeText(detail, 500)]);
  }

  private async openIncident(t: Db, check: ResolvedCheck, kind: 'down' | 'degraded', input: RecordInput, st: StateRow, firstFailureAt: number, failures: number, notify: boolean): Promise<string> {
    const at = input.scheduledAt;
    const now = input.completedAt;
    const id = incidentId(at);
    const p = check.policy;
    const r = input.result;
    await t.run(
      `INSERT INTO incidents (id, check_id, environment, cluster, service, operation, importance, kind, state, first_failure_at, opened_at, last_failure_at, last_success_before,
         reason_code, reason_class, detail, expected, observed, revision_id, notified_groups, open_notified, next_reminder_at, escalate_at, failed_checks, updated_at, scope, owner)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        id,
        check.id,
        check.environment,
        check.cluster,
        check.service,
        check.operation,
        check.importance,
        kind,
        'open',
        firstFailureAt,
        at,
        kind === 'down' ? at : null,
        st.last_success_at,
        r.reasonCode,
        r.reasonClass,
        sanitizeText(r.detail),
        check.expectedSummary,
        sanitizeText(r.observed),
        this.d.catalog.revisionId,
        '[]',
        0,
        p.repeatMs ? at + p.repeatMs : null,
        p.escalateAfterMs ? at + p.escalateAfterMs : null,
        kind === 'down' ? failures : 0,
        now,
        check.scope,
        check.owner,
      ],
    );
    await t.run('UPDATE check_state SET open_incident_id = ? WHERE check_id = ?', [id, check.id]);
    await this.event(t, id, now, 'opened', null, `${kind} confirmed: ${r.reasonCode} – ${r.detail}`);
    if (p.digestOnly) await this.event(t, id, now, 'digest_only', null, 'importance policy sends this incident in the daily digest only');
    else if (!notify) await this.event(t, id, now, 'notification_held', null, 'an active silence or maintenance window holds notifications; monitoring continues');
    else await this.sendOpen(t, id, check, now);
    return id;
  }

  private async sendOpen(t: Db, id: string, check: ResolvedCheck, now: number): Promise<void> {
    const inc = (await t.get<IncidentRow>('SELECT * FROM incidents WHERE id = ?', [id]))!;
    const targets = routeFor(this.d.catalog, check).notify;
    await this.enqueue(t, inc, check, 'open', targets, `${id}:open`, now);
    await t.run('UPDATE incidents SET open_notified = 1, notified_groups = ?, updated_at = ? WHERE id = ?', [JSON.stringify(targets), now, id]);
  }

  private async resolveIncident(t: Db, inc: IncidentRow, check: ResolvedCheck, at: number, now: number): Promise<void> {
    await t.run("UPDATE incidents SET state = 'resolved', resolved_at = ?, resolved_by = 'pulse', next_reminder_at = NULL, updated_at = ? WHERE id = ?", [at, now, inc.id]);
    await t.run('UPDATE check_state SET open_incident_id = NULL WHERE check_id = ?', [check.id]);
    // Outage notices that have not been delivered yet are now stale: never send them after recovery.
    const cancelled = await t.run(
      "UPDATE notification_jobs SET state = 'cancelled', last_error = 'incident resolved before delivery', updated_at = ? WHERE incident_id = ? AND state IN ('pending','failed','blocked') AND event <> 'resolved'",
      [now, inc.id],
    );
    await this.event(t, inc.id, now, 'resolved', null, `${check.policy.successesToResolve} consecutive valid scheduled checks${cancelled ? `; ${cancelled} undelivered notice(s) cancelled` : ''}`);
    // Recovery goes once to every group that was actually sent (or may have been sent) an outage notice.
    const sent = await t.all<{ target_groups: string }>(
      "SELECT target_groups FROM notification_jobs WHERE incident_id = ? AND event <> 'resolved' AND (state = 'accepted' OR state = 'sending' OR attempts > 0)",
      [inc.id],
    );
    const groups = [...new Set(sent.flatMap((s) => JSON.parse(s.target_groups) as string[]))];
    if (groups.length) {
      const fresh = (await t.get<IncidentRow>('SELECT * FROM incidents WHERE id = ?', [inc.id]))!;
      await this.enqueue(t, fresh, check, 'resolved', groups, `${inc.id}:resolved`, now);
    }
  }

  async enqueue(t: Db, inc: IncidentRow, check: ResolvedCheck | undefined, event: NotifyEvent, targets: string[], dedupeKey: string, now: number, combinedReminder = false): Promise<boolean> {
    const recipients = resolveTargets(this.d.catalog, targets, this.d.env);
    const { subject, body } = await composeAlert(t, event, inc, check, { now, publicUrl: this.d.publicUrl, timeZone: this.d.timeZone, groups: targets.map((x) => (x.startsWith('owner:') ? `${x.slice(6)} (owner)` : x)), owner: check?.owner ?? '-', combinedReminder });
    const state = recipients.length ? 'pending' : 'blocked';
    const n = await t.run(
      `INSERT INTO notification_jobs (id, incident_id, event, target_groups, recipients, dedupe_key, subject, body, state, attempts, max_attempts, next_attempt_at, created_at, updated_at, last_error)
       VALUES (?,?,?,?,?,?,?,?,?,0,?,?,?,?,?) ON CONFLICT (dedupe_key) DO NOTHING`,
      [newId(), inc.id, event, JSON.stringify(targets), JSON.stringify(recipients), dedupeKey, subject, body, state, this.d.maxAttempts, now, now, now, recipients.length ? null : 'no recipients resolved for target groups'],
    );
    if (n) await this.event(t, inc.id, now, `notify_${event}`, null, `queued for ${targets.join(', ')}`);
    return n > 0;
  }

  /**
   * Time-driven evaluation: releases notifications held by expired suppressions, and sends due
   * reminders/escalations. A reminder and an escalation that fall due together become one message.
   */
  async evaluateTimers(now: number): Promise<number> {
    const open = await this.d.db.all<IncidentRow>("SELECT * FROM incidents WHERE state = 'open' AND acknowledged_at IS NULL");
    if (!open.length) return 0;
    const sups = await activeSuppressions(this.d.db, now);
    let queued = 0;
    for (const inc of open) {
      const check = this.d.catalog.byId.get(inc.check_id);
      if (!check || check.policy.digestOnly) continue;
      if (!suppressionFor(sups, check).notify) continue;
      await this.d.db.tx(async (t) => {
        const cur = (await t.get<IncidentRow>('SELECT * FROM incidents WHERE id = ?', [inc.id]))!;
        if (cur.state !== 'open' || cur.acknowledged_at) return;
        if (!cur.open_notified) {
          await this.event(t, cur.id, now, 'notification_released', null, 'suppression ended while the incident is still open');
          await this.sendOpen(t, cur.id, check, now);
          queued++;
          return;
        }
        const notified = JSON.parse(cur.notified_groups) as string[];
        const reminderDue = cur.next_reminder_at != null && now >= cur.next_reminder_at;
        const secondary = routeFor(this.d.catalog, check).escalate.filter((g) => !notified.includes(g));
        const escalationDue = cur.escalate_at != null && cur.escalated_at == null && now >= cur.escalate_at;
        let nextReminder = cur.next_reminder_at;
        if (reminderDue && check.policy.repeatMs) while (nextReminder! <= now) nextReminder! += check.policy.repeatMs;
        if (escalationDue) {
          if (secondary.length) {
            const targets = reminderDue ? [...new Set([...notified, ...secondary])] : secondary;
            if (await this.enqueue(t, cur, check, 'escalation', targets, `${cur.id}:escalation`, now, reminderDue)) queued++;
            await t.run('UPDATE incidents SET escalated_at = ?, notified_groups = ?, next_reminder_at = ?, updated_at = ? WHERE id = ?', [
              now,
              JSON.stringify([...new Set([...notified, ...secondary])]),
              nextReminder,
              now,
              cur.id,
            ]);
          } else {
            await this.event(t, cur.id, now, 'escalation_skipped', null, 'no escalation contact point is configured for this monitor');
            await t.run('UPDATE incidents SET escalated_at = ?, updated_at = ? WHERE id = ?', [now, now, cur.id]);
            if (reminderDue) {
              if (await this.enqueue(t, cur, check, 'reminder', notified, `${cur.id}:reminder:${cur.next_reminder_at}`, now)) queued++;
              await t.run('UPDATE incidents SET next_reminder_at = ? WHERE id = ?', [nextReminder, cur.id]);
            }
          }
        } else if (reminderDue) {
          if (await this.enqueue(t, cur, check, 'reminder', notified, `${cur.id}:reminder:${cur.next_reminder_at}`, now)) queued++;
          await t.run('UPDATE incidents SET next_reminder_at = ?, updated_at = ? WHERE id = ?', [nextReminder, now, cur.id]);
        }
      });
    }
    return queued;
  }

  /** Daily digest for digest-only (low importance) incidents. Deduplicated per group and calendar day in the digest time zone. */
  async runDigest(now: number): Promise<number> {
    const { day, hour } = zonedClock(now, this.d.digest.zone);
    if (hour < this.d.digest.hour) return 0;
    const rows = await this.d.db.all<IncidentRow>("SELECT * FROM incidents WHERE importance = 'low' AND (state = 'open' OR resolved_at >= ?) ORDER BY opened_at", [now - 86_400_000]);
    const byGroup = new Map<string, IncidentRow[]>();
    for (const r of rows) {
      const c = this.d.catalog.byId.get(r.check_id);
      if (!c || !c.policy.digestOnly) continue;
      for (const g of routeFor(this.d.catalog, c).notify) byGroup.set(g, [...(byGroup.get(g) ?? []), r]);
    }
    let n = 0;
    for (const [group, list] of byGroup) {
      const { subject, body } = digestFor(group, this.d.catalog.environment, list, now, this.d.publicUrl, this.d.timeZone);
      const recipients = resolveTargets(this.d.catalog, [group], this.d.env);
      n += await this.d.db.run(
        `INSERT INTO notification_jobs (id, incident_id, event, target_groups, recipients, dedupe_key, subject, body, state, attempts, max_attempts, next_attempt_at, created_at, updated_at)
         VALUES (?,NULL,'digest',?,?,?,?,?,?,0,?,?,?,?) ON CONFLICT (dedupe_key) DO NOTHING`,
        [newId(), JSON.stringify([group]), JSON.stringify(recipients), `digest:${group}:${day}`, subject, body, recipients.length ? 'pending' : 'blocked', this.d.maxAttempts, now, now, now],
      );
    }
    return n;
  }

  async acknowledge(id: string, actor: Actor, note: string, now: number): Promise<IncidentRow | null> {
    return this.d.db.tx(async (t) => {
      const inc = await t.get<IncidentRow>('SELECT * FROM incidents WHERE id = ?', [id]);
      if (!inc || inc.state !== 'open') return null;
      if (!inc.acknowledged_at) {
        await t.run('UPDATE incidents SET acknowledged_at = ?, acknowledged_by = ?, updated_at = ? WHERE id = ?', [now, sanitizeText(actor.id, 120), now, id]);
        await this.event(t, id, now, 'acknowledged', actor.id, note || 'acknowledged; reminders and escalation stopped, monitoring continues');
        await audit(t, now, actor, 'incident.acknowledge', id, { note });
      }
      return (await t.get<IncidentRow>('SELECT * FROM incidents WHERE id = ?', [id]))!;
    });
  }

  /**
   * Ends an open incident without recovery evidence: an operator decision (false alarm, known and
   * accepted) or because its monitor was disabled or deleted. Pending outage notices are cancelled,
   * failure counters restart, and groups that were already emailed get one CLOSED message.
   * If the dependency is still failing, the next threshold breach opens a new incident.
   */
  async close(id: string, actor: Actor, reason: string, now: number, opts: { notify?: boolean } = {}): Promise<IncidentRow | null> {
    return this.d.db.tx(async (t) => {
      const inc = await t.get<IncidentRow>('SELECT * FROM incidents WHERE id = ?', [id]);
      if (!inc || inc.state !== 'open') return null;
      const why = sanitizeText(reason, 300);
      await t.run("UPDATE incidents SET state = 'closed', resolved_at = ?, resolved_by = ?, resolution = ?, next_reminder_at = NULL, updated_at = ? WHERE id = ?", [now, sanitizeText(actor.id, 120), why, now, id]);
      await t.run('UPDATE check_state SET open_incident_id = NULL, consecutive_failures = 0, consecutive_slow = 0, streak_started_at = NULL WHERE check_id = ? AND open_incident_id = ?', [inc.check_id, id]);
      const cancelled = await t.run(
        "UPDATE notification_jobs SET state = 'cancelled', last_error = 'incident closed before delivery', updated_at = ? WHERE incident_id = ? AND state IN ('pending','failed','blocked')",
        [now, id],
      );
      await this.event(t, id, now, 'closed', actor.id, `${why}${cancelled ? `; ${cancelled} undelivered notice(s) cancelled` : ''}`);
      await audit(t, now, actor, 'incident.close', id, { reason: why });
      if (opts.notify !== false) {
        const sent = await t.all<{ target_groups: string }>("SELECT target_groups FROM notification_jobs WHERE incident_id = ? AND (state = 'accepted' OR state = 'sending' OR attempts > 0)", [id]);
        const groups = [...new Set(sent.flatMap((s) => JSON.parse(s.target_groups) as string[]))];
        const fresh = (await t.get<IncidentRow>('SELECT * FROM incidents WHERE id = ?', [id]))!;
        if (groups.length) await this.enqueue(t, fresh, this.d.catalog.byId.get(inc.check_id), 'closed', groups, `${id}:closed`, now);
      }
      return (await t.get<IncidentRow>('SELECT * FROM incidents WHERE id = ?', [id]))!;
    });
  }

  /** Adds a free-text note to the incident timeline. */
  async addNote(id: string, actor: Actor, text: string, now: number): Promise<boolean> {
    return this.d.db.tx(async (t) => {
      const inc = await t.get<IncidentRow>('SELECT id FROM incidents WHERE id = ?', [id]);
      if (!inc) return false;
      await this.event(t, id, now, 'note', actor.id, text);
      await audit(t, now, actor, 'incident.note', id, { length: text.length });
      return true;
    });
  }

  /** Records the post-incident review: root cause, what fixed it and who fixed it. Editable at any time. */
  async review(id: string, actor: Actor, input: { rootCause?: string; resolution?: string; fixedBy?: string }, now: number): Promise<IncidentRow | null> {
    return this.d.db.tx(async (t) => {
      const inc = await t.get<IncidentRow>('SELECT * FROM incidents WHERE id = ?', [id]);
      if (!inc) return null;
      const v = (x: string | undefined, cur: string | null, max: number) => (x === undefined ? cur : sanitizeText(x, max).trim() || null);
      const rootCause = v(input.rootCause, inc.root_cause, 2000);
      const resolution = v(input.resolution, inc.resolution ?? null, 2000);
      const fixedBy = v(input.fixedBy, inc.fixed_by, 120);
      await t.run('UPDATE incidents SET root_cause = ?, resolution = ?, fixed_by = ?, review_by = ?, review_at = ?, updated_at = ? WHERE id = ?', [rootCause, resolution, fixedBy, sanitizeText(actor.id, 120), now, now, id]);
      await this.event(t, id, now, 'review_updated', actor.id, 'post-incident review updated');
      await audit(t, now, actor, 'incident.review', id, { fields: Object.keys(input).join(',') });
      return (await t.get<IncidentRow>('SELECT * FROM incidents WHERE id = ?', [id]))!;
    });
  }
}
