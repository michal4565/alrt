import type { Db } from '../db/db.js';

/**
 * Database-backed leader lease. Exactly one instance runs the scheduler and notification worker.
 * Combined with the unique (check, kind, slot) result index this prevents duplicate runs during
 * restarts and overlapping deployments even if the Deployment strategy is changed from Recreate.
 */
export class Lease {
  constructor(
    private db: Db,
    private name: string,
    private holder: string,
    private ttlMs: number,
  ) {}

  async acquire(now: number): Promise<boolean> {
    await this.db.run(
      `INSERT INTO leases (name, holder, expires_at) VALUES (?, ?, ?)
       ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
       WHERE leases.holder = excluded.holder OR leases.expires_at < ?`,
      [this.name, this.holder, now + this.ttlMs, now],
    );
    const row = await this.db.get<{ holder: string }>('SELECT holder FROM leases WHERE name = ?', [this.name]);
    return row?.holder === this.holder;
  }

  async release(): Promise<void> {
    await this.db.run('UPDATE leases SET expires_at = 0 WHERE name = ? AND holder = ?', [this.name, this.holder]);
  }
}
