import type { ResolvedCheck, RuntimeCatalog } from '../config/catalog.js';
import type { Db } from '../db/db.js';
import { ensureState, type IncidentService, type StateRow } from '../engine/incidents.js';
import { activeSuppressions, newId, openFault, resolveFault, suppressionFor } from '../engine/support.js';
import type { Metrics } from '../metrics.js';
import type { NotificationWorker } from '../notify/worker.js';
import { runProbe, type ProbeDeps } from '../probe/probe.js';
import type { Clock } from '../util/clock.js';
import type { Logger } from '../util/log.js';
import type { Lease } from './lease.js';

export interface SchedulerDeps {
  db: Db;
  clock: Clock;
  catalog: RuntimeCatalog;
  probe: ProbeDeps;
  incidents: IncidentService;
  worker: NotificationWorker;
  lease: Lease;
  log: Logger;
  metrics: Metrics;
  gapFaultIntervals: number;
  housekeeping?: (now: number) => Promise<void>;
}

/** First slot at or after `now` on the grid k*interval + offset (spreads checks over time). */
export function firstSlot(now: number, intervalMs: number, offsetMs: number): number {
  return Math.ceil((now - offsetMs) / intervalMs) * intervalMs + offsetMs;
}

export class Scheduler {
  private inflight = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private draining = false;
  leader = false;
  lastTickAt: number | null = null;

  constructor(private d: SchedulerDeps) {}

  setCatalog(c: RuntimeCatalog): void {
    this.d.catalog = c;
    this.d.probe.catalog = c;
  }

  /**
   * One scheduling pass. Runs every due check exactly once per slot, records skipped slots as gaps,
   * then evaluates reminder/escalation timers. With wait=false (production loop) probes continue in
   * the background so a slow dependency never delays other checks.
   */
  async tick(opts: { wait?: boolean } = {}): Promise<void> {
    const wait = opts.wait ?? true;
    const now = this.d.clock.now();
    this.leader = await this.d.lease.acquire(now);
    this.d.metrics.leader.set(this.leader ? 1 : 0);
    if (!this.leader) return;

    const states = new Map((await this.d.db.all<StateRow>('SELECT * FROM check_state')).map((s) => [s.check_id, s]));
    const sups = await activeSuppressions(this.d.db, now);
    const runs: Promise<void>[] = [];
    let stale = 0;

    for (const check of this.d.catalog.checks) {
      if (!check.enabled) continue;
      if (check.configError) {
        await openFault(this.d.db, 'config_error', check.id, check.configError, now);
        continue;
      }
      const I = check.policy.intervalMs;
      let st = states.get(check.id);
      if (!st) st = await ensureState(this.d.db, check.id, now);
      if (st.next_due_at == null) {
        const first = firstSlot(now, I, check.offsetMs);
        await this.d.db.run('UPDATE check_state SET next_due_at = ?, updated_at = ? WHERE check_id = ?', [first, now, check.id]);
        st.next_due_at = first;
      }
      const ref = st.last_result_at ?? st.first_seen_at ?? now;
      if (now - ref > 2 * I) stale++;
      if (st.next_due_at > now) continue;

      const due = st.next_due_at;
      const latest = due + Math.floor((now - due) / I) * I;
      const missed = Math.round((latest - due) / I);
      if (this.inflight.has(check.id)) {
        // Previous run still going: never overlap runs of the same identity.
        await this.gap(check, latest, latest + I, 1, 'overrun', now);
        await this.d.db.run('UPDATE check_state SET next_due_at = ? WHERE check_id = ?', [latest + I, check.id]);
        continue;
      }
      if (missed > 0) await this.gap(check, due, latest, missed, 'scheduler_unavailable', now);
      else await resolveFault(this.d.db, 'schedule_gap', check.id, now);

      if (st.deferred_until && st.deferred_until > latest) {
        const next = firstSlot(st.deferred_until, I, check.offsetMs);
        await this.gap(check, latest, next, Math.max(1, Math.round((next - latest) / I)), 'rate_limited', now);
        await this.d.db.run('UPDATE check_state SET next_due_at = ? WHERE check_id = ?', [next, check.id]);
        continue;
      }
      await this.d.db.run('UPDATE check_state SET next_due_at = ?, updated_at = ? WHERE check_id = ?', [latest + I, now, check.id]);
      runs.push(this.runOne(check, latest, suppressionFor(sups, check).maintenance));
    }
    this.d.metrics.stale.set(stale);

    const finish = async () => {
      await this.d.incidents.evaluateTimers(this.d.clock.now());
      await this.d.incidents.runDigest(this.d.clock.now());
      await this.d.housekeeping?.(this.d.clock.now());
    };
    if (wait) {
      await Promise.all(runs);
      await finish();
    } else {
      await finish();
    }
    this.lastTickAt = now;
    this.d.metrics.heartbeat.set(Math.floor(now / 1000));
    await this.d.db.run('INSERT INTO kv (k, v, updated_at) VALUES (?,?,?) ON CONFLICT (k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at', ['scheduler_heartbeat', String(now), now]);
  }

  private async gap(check: ResolvedCheck, from: number, to: number, missed: number, reason: string, now: number): Promise<void> {
    await this.d.db.run('INSERT INTO schedule_gaps (id, check_id, from_at, to_at, missed, reason, recorded_at) VALUES (?,?,?,?,?,?,?)', [newId(), check.id, from, to, missed, reason, now]);
    // Missing data never counts toward recovery.
    await this.d.db.run('UPDATE check_state SET consecutive_ok = 0 WHERE check_id = ?', [check.id]);
    this.d.metrics.skipped.inc({ check_id: check.id, reason }, missed);
    this.d.log.warn('scheduled slots skipped', { checkId: check.id, missed, reason });
    if (missed >= this.d.gapFaultIntervals && reason !== 'rate_limited') {
      await openFault(this.d.db, 'schedule_gap', check.id, `${missed} consecutive scheduled checks missed (${reason})`, now);
    }
  }

  private async runOne(check: ResolvedCheck, slot: number, inMaintenance: boolean): Promise<void> {
    this.inflight.add(check.id);
    const correlationId = newId();
    try {
      const startedAt = this.d.clock.now();
      this.d.metrics.queueDelay.observe(Math.max(0, startedAt - slot) / 1000);
      const t0 = performance.now();
      const result = await runProbe(check, this.d.probe, correlationId);
      if (!result.durationMs) result.durationMs = Math.round(performance.now() - t0);
      const completedAt = Math.max(this.d.clock.now(), startedAt);
      const rec = await this.d.incidents.record({ check, kind: 'scheduled', scheduledAt: slot, startedAt, completedAt, result, correlationId, inMaintenance });
      if (rec.duplicate) {
        this.d.log.warn('duplicate scheduled result ignored', { checkId: check.id, slot, correlationId });
        return;
      }
      if (result.retryAfterMs) await this.d.db.run('UPDATE check_state SET deferred_until = ? WHERE check_id = ?', [completedAt + result.retryAfterMs, check.id]);
      if (result.outcome === 'error') await openFault(this.d.db, 'probe_error', check.id, `${result.reasonCode}: ${result.detail}`, completedAt);
      this.d.metrics.results.inc({ check_id: check.id, outcome: result.outcome, reason: result.reasonCode });
      if (result.outcome === 'ok' || result.outcome === 'slow') this.d.metrics.latency.observe({ check_id: check.id }, result.durationMs / 1000);
      const level = result.outcome === 'ok' ? 'success' : result.outcome === 'slow' ? 'warn' : 'error';
      this.d.log[level]('check completed', {
        checkId: check.id,
        correlationId,
        revision: this.d.catalog.revisionId,
        outcome: result.outcome,
        reason: result.reasonCode,
        httpStatus: result.httpStatus,
        durationMs: result.durationMs,
        slot: new Date(slot).toISOString(),
      });
    } catch (e) {
      this.d.log.error('check run failed internally', { checkId: check.id, correlationId, errCode: (e as { code?: string }).code ?? 'INTERNAL' });
    } finally {
      this.inflight.delete(check.id);
    }
  }

  start(intervalMs = 1000): void {
    this.timer = setInterval(() => {
      if (!this.ticking) {
        this.ticking = true;
        this.tick({ wait: false })
          .catch((e) => this.d.log.error('scheduler tick failed', { errCode: (e as { code?: string }).code ?? 'INTERNAL' }))
          .finally(() => (this.ticking = false));
      }
      if (!this.draining && this.leader) {
        this.draining = true;
        this.d.worker
          .drain(this.d.clock.now())
          .catch((e) => this.d.log.error('notification worker failed', { errCode: (e as { code?: string }).code ?? 'INTERNAL' }))
          .finally(() => (this.draining = false));
      }
    }, intervalMs);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const until = Date.now() + 10_000;
    while ((this.inflight.size || this.ticking) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    await this.d.lease.release().catch(() => undefined);
  }
}
