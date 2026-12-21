import type { ResolvedCheck } from '../config/catalog.js';
import type { Db } from '../db/db.js';
import { withoutSync } from '../db/sync.js';
import type { Logger } from '../util/log.js';
import { hourStart } from '../util/time.js';
import { aggregateHours } from './stats.js';

const DAY = 86_400_000;

export interface RetentionPolicy {
  resultsDays: number;
  historyDays: number;
}

/**
 * Hourly housekeeping: aggregate first, then delete. Raw results are only removed for hours that
 * have been aggregated; unresolved incidents and their notification history are never removed.
 * Removals only shrink the local store: they are not copied, so the database keeps the full history.
 */
export class Retention {
  constructor(
    private d: { db: Db; log: Logger; policy: RetentionPolicy; checks: () => ResolvedCheck[] },
  ) {}

  async maybeRun(now: number): Promise<void> {
    const last = await this.d.db.get<{ v: string }>("SELECT v FROM kv WHERE k = 'retention_last_run'");
    if (last && now - Number(last.v) < 3_600_000) return;
    await this.run(now);
  }

  async run(now: number): Promise<Record<string, number>> {
    const db = this.d.db;
    const current = hourStart(now);
    const mark = await db.get<{ v: string }>("SELECT v FROM kv WHERE k = 'aggregated_until'");
    const oldest = await db.get<{ m: number | null }>("SELECT MIN(scheduled_at) AS m FROM check_results WHERE kind = 'scheduled'");
    const from = mark ? Number(mark.v) : oldest?.m != null ? hourStart(Number(oldest.m)) : current;
    // Every hour that still has raw rows is aggregated before anything is deleted.
    const start = Math.min(from - 3_600_000, oldest?.m != null ? hourStart(Number(oldest.m)) : current);
    const aggregated = await aggregateHours(db, this.d.checks(), start, current);
    await db.run('INSERT INTO kv (k, v, updated_at) VALUES (?,?,?) ON CONFLICT (k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at', ['aggregated_until', String(current), now]);

    const rawCutoff = Math.min(now - this.d.policy.resultsDays * DAY, current);
    const histCutoff = now - this.d.policy.historyDays * DAY;
    const out: Record<string, number> = { aggregated };
    await withoutSync(db, async (t) => {
      out.results = await t.run('DELETE FROM check_results WHERE scheduled_at < ?', [rawCutoff]);
      out.capturedMail = await t.run('DELETE FROM captured_mail WHERE at < ?', [rawCutoff]);
      out.aggregates = await t.run('DELETE FROM hourly_aggregates WHERE hour_start < ?', [histCutoff]);
      out.gaps = await t.run('DELETE FROM schedule_gaps WHERE to_at < ?', [histCutoff]);
      out.audit = await t.run('DELETE FROM audit_events WHERE at < ?', [histCutoff]);
      out.activity = await t.run('DELETE FROM user_activity WHERE at < ?', [histCutoff]);
      out.faults = await t.run('DELETE FROM monitoring_faults WHERE resolved_at IS NOT NULL AND resolved_at < ?', [histCutoff]);
      out.suppressions = await t.run('DELETE FROM suppressions WHERE ends_at < ?', [histCutoff]);
      out.sessions = await t.run('DELETE FROM sessions WHERE ended_at IS NOT NULL AND ended_at < ?', [histCutoff]);
    });
    await withoutSync(db, async (t) => {
      const old = "SELECT id FROM incidents WHERE state = 'resolved' AND resolved_at < ?";
      await t.run(`DELETE FROM delivery_attempts WHERE job_id IN (SELECT id FROM notification_jobs WHERE incident_id IN (${old}))`, [histCutoff]);
      await t.run(`DELETE FROM notification_jobs WHERE incident_id IN (${old})`, [histCutoff]);
      await t.run(`DELETE FROM incident_events WHERE incident_id IN (${old})`, [histCutoff]);
      out.incidents = await t.run("DELETE FROM incidents WHERE state = 'resolved' AND resolved_at < ?", [histCutoff]);
      await t.run("DELETE FROM delivery_attempts WHERE job_id IN (SELECT id FROM notification_jobs WHERE incident_id IS NULL AND created_at < ?)", [histCutoff]);
      await t.run('DELETE FROM notification_jobs WHERE incident_id IS NULL AND created_at < ?', [histCutoff]);
    });
    await db.run('INSERT INTO kv (k, v, updated_at) VALUES (?,?,?) ON CONFLICT (k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at', ['retention_last_run', String(now), now]);
    this.d.log.success('retention completed', out);
    return out;
  }
}
