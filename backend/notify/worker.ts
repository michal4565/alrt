import type { Db } from '../db/db.js';
import { newId, openFault, resolveFault } from '../engine/support.js';
import type { Logger } from '../util/log.js';
import { sanitizeText } from '../util/sanitize.js';
import type { Transport } from './transports.js';

export interface JobRow {
  id: string;
  incident_id: string | null;
  event: string;
  target_groups: string;
  recipients: string;
  dedupe_key: string;
  subject: string;
  body: string;
  state: 'pending' | 'sending' | 'accepted' | 'failed' | 'exhausted' | 'cancelled' | 'blocked';
  attempts: number;
  max_attempts: number;
  next_attempt_at: number;
  created_at: number;
  transport: string | null;
  last_error: string | null;
}

export interface WorkerHooks {
  onAccepted?(job: JobRow, transport: string): void;
  onFailed?(job: JobRow, transport: string, exhausted: boolean): void;
  onBlocked?(job: JobRow): void;
}

const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 600_000, 900_000];

/**
 * Delivers queued notification jobs. Delivery failures never create dependency incidents or emails
 * (no recursion): they surface as job state, monitoring faults and metrics only.
 */
export class NotificationWorker {
  constructor(
    private d: { db: Db; transports: Transport[]; from: string; fromHeader?: string; log: Logger; hooks?: WorkerHooks },
  ) {}

  setTransports(t: Transport[]): void {
    this.d.transports = t;
  }

  setFrom(from: string, fromHeader?: string): void {
    this.d.from = from;
    this.d.fromHeader = fromHeader;
  }

  transportNames(): string[] {
    return this.d.transports.map((t) => t.name);
  }

  /** Transports whose own dependency check has an open incident are skipped in favor of an independent route. */
  private async usableTransports(): Promise<{ usable: Transport[]; skipped: string[] }> {
    const usable: Transport[] = [];
    const skipped: string[] = [];
    for (const tr of this.d.transports) {
      if (tr.dependsOnChecks.length) {
        const ph = tr.dependsOnChecks.map(() => '?').join(',');
        const down = await this.d.db.get(`SELECT id FROM incidents WHERE state = 'open' AND kind = 'down' AND check_id IN (${ph})`, tr.dependsOnChecks);
        if (down) {
          skipped.push(tr.name);
          continue;
        }
      }
      usable.push(tr);
    }
    return { usable, skipped };
  }

  async drain(now: number, limit = 50): Promise<number> {
    const jobs = await this.d.db.all<JobRow>("SELECT * FROM notification_jobs WHERE state IN ('pending','failed','blocked') AND next_attempt_at <= ? ORDER BY created_at LIMIT ?", [now, limit]);
    let delivered = 0;
    for (const job of jobs) if (await this.deliver(job, now)) delivered++;
    const stuck = await this.d.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notification_jobs WHERE state = 'blocked'");
    if (!Number(stuck?.n)) await resolveFault(this.d.db, 'delivery_blocked', null, now);
    return delivered;
  }

  private async deliver(job: JobRow, now: number): Promise<boolean> {
    // Claim the job; another worker (or a racing call) loses the update.
    const claimed = await this.d.db.run("UPDATE notification_jobs SET state = 'sending', updated_at = ? WHERE id = ? AND state = ?", [now, job.id, job.state]);
    if (!claimed) return false;

    if (job.incident_id && job.event !== 'resolved') {
      const inc = await this.d.db.get<{ state: string }>('SELECT state FROM incidents WHERE id = ?', [job.incident_id]);
      if (inc?.state === 'resolved') {
        await this.d.db.run("UPDATE notification_jobs SET state = 'cancelled', last_error = 'incident resolved before delivery', updated_at = ? WHERE id = ?", [now, job.id]);
        return false;
      }
    }
    const recipients = JSON.parse(job.recipients) as string[];
    if (!recipients.length) {
      await this.block(job, now, 'no recipients resolved for target groups');
      return false;
    }
    const { usable, skipped } = await this.usableTransports();
    if (!usable.length) {
      await this.block(job, now, skipped.length ? `all transports unavailable (${skipped.join(', ')} depend on a failed check)` : 'no mail transport configured');
      return false;
    }
    const attempt = job.attempts + 1;
    let lastDetail = '';
    let lastName = usable[0].name;
    for (const tr of usable) {
      const started = Date.now();
      const res = await tr.send({ jobId: job.id, from: this.d.from, fromHeader: this.d.fromHeader, to: recipients, subject: job.subject, text: job.body });
      lastDetail = res.detail;
      lastName = tr.name;
      await this.d.db.run('INSERT INTO delivery_attempts (id, job_id, attempt, at, transport, outcome, detail, duration_ms) VALUES (?,?,?,?,?,?,?,?)', [
        newId(),
        job.id,
        attempt,
        now,
        tr.name,
        res.accepted ? 'accepted' : 'failed',
        sanitizeText(`${res.detail}${skipped.length ? ` (skipped: ${skipped.join(', ')})` : ''}`),
        Date.now() - started,
      ]);
      if (res.accepted) {
        await this.d.db.run("UPDATE notification_jobs SET state = 'accepted', attempts = ?, transport = ?, provider_ref = ?, accepted_at = ?, last_error = NULL, updated_at = ? WHERE id = ?", [
          attempt,
          tr.name,
          res.providerRef ?? null,
          now,
          now,
          job.id,
        ]);
        this.d.log.success('notification accepted by provider', { jobId: job.id, incidentId: job.incident_id, event: job.event, transport: tr.name, attempt });
        this.d.hooks?.onAccepted?.(job, tr.name);
        return true;
      }
    }
    const exhausted = attempt >= job.max_attempts;
    await this.d.db.run('UPDATE notification_jobs SET state = ?, attempts = ?, transport = ?, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?', [
      exhausted ? 'exhausted' : 'failed',
      attempt,
      lastName,
      sanitizeText(lastDetail),
      now + BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)],
      now,
      job.id,
    ]);
    if (exhausted) await openFault(this.d.db, 'delivery_exhausted', null, `notification ${job.id} (${job.event}) exhausted ${attempt} attempts`, now);
    this.d.log.warn('notification delivery failed', { jobId: job.id, incidentId: job.incident_id, transport: lastName, attempt, exhausted });
    this.d.hooks?.onFailed?.(job, lastName, exhausted);
    return false;
  }

  private async block(job: JobRow, now: number, reason: string): Promise<void> {
    await this.d.db.run("UPDATE notification_jobs SET state = 'blocked', last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?", [reason, now + 60_000, now, job.id]);
    await openFault(this.d.db, 'delivery_blocked', null, `pending alerts cannot be delivered: ${reason}`, now);
    this.d.log.error('notification blocked: no independent delivery route', { jobId: job.id, incidentId: job.incident_id });
    this.d.hooks?.onBlocked?.(job);
  }

  /** Operator retry of an exhausted or blocked job. */
  async retry(id: string, now: number): Promise<boolean> {
    return (await this.d.db.run("UPDATE notification_jobs SET state = 'pending', max_attempts = attempts + 3, next_attempt_at = ?, updated_at = ? WHERE id = ? AND state IN ('exhausted','blocked','failed')", [now, now, id])) > 0;
  }
}
