import type { Db } from './db.js';
import { migrate } from './migrations.js';
import type { Logger } from '../util/log.js';
import { sanitizeText } from '../util/sanitize.js';

/**
 * Local-first storage with a background copy to the PostgreSQL server.
 *
 * Pulse always reads and writes its local store (embedded PostgreSQL in data/pgdata on a laptop,
 * on the mounted volume in OpenShift). When PULSE_DATABASE is on, every change is also written to a
 * change log in the local store by database triggers. Every PULSE_DB_SYNC_SECONDS the change log is
 * sent to the server over a connection that is opened for the copy and closed straight after. If the
 * server cannot be reached the changes stay in the log and go with the next successful copy.
 *
 * The change log keeps one entry per row (the latest version), so a row that changes many times
 * while the server is down is sent once. Old rows that the local store removes to stay small are
 * NOT removed from the server, so the server keeps the full history for reports.
 */

const DAY = 86_400_000;
const BATCH = 500;
const MAX_TRIES = 5;
/** Tables that only make sense on this machine. */
const LOCAL_ONLY = new Set(['leases', 'kv', 'schema_migrations', 'sync_outbox', 'captured_mail']);
/** Sign-in token fingerprints never leave the machine. */
const ROW_TRANSFORM: Record<string, (alias: string) => string> = {
  sessions: (a) => `to_jsonb(${a}) || jsonb_build_object('token_hash', 'copied:' || ${a}.id)`,
};

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Runs fn in a transaction whose changes are kept on this machine only (housekeeping, restore). */
export async function withoutSync<T>(db: Db, fn: (t: Db) => Promise<T>): Promise<T> {
  return db.tx(async (t) => {
    await t.exec("SET LOCAL pulse.sync_skip = 'on'");
    return fn(t);
  });
}

export interface TableInfo {
  name: string;
  pk: string[];
  cols: string[];
}

/** Tables (with primary keys) of the current schema that are copied to the server. */
export async function syncedTables(db: Db): Promise<TableInfo[]> {
  const cols = await db.all<{ t: string; c: string }>(
    `SELECT table_name AS t, column_name AS c FROM information_schema.columns
     WHERE table_schema = current_schema() ORDER BY table_name, ordinal_position`,
  );
  const pks = await db.all<{ t: string; c: string }>(
    `SELECT tc.table_name AS t, k.column_name AS c
     FROM information_schema.table_constraints tc
     JOIN information_schema.key_column_usage k
       ON k.constraint_name = tc.constraint_name AND k.table_schema = tc.table_schema AND k.table_name = tc.table_name
     WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = current_schema()
     ORDER BY tc.table_name, k.ordinal_position`,
  );
  const byTable = new Map<string, TableInfo>();
  for (const r of cols) {
    if (LOCAL_ONLY.has(r.t)) continue;
    const t = byTable.get(r.t) ?? { name: r.t, pk: [], cols: [] };
    t.cols.push(r.c);
    byTable.set(r.t, t);
  }
  for (const r of pks) byTable.get(r.t)?.pk.push(r.c);
  return [...byTable.values()].filter((t) => t.pk.length).sort((a, b) => a.name.localeCompare(b.name));
}

const pkText = (t: TableInfo, alias: string) => `jsonb_build_array(${t.pk.map((c) => `${alias}.${q(c)}`).join(', ')})::text`;
const rowJson = (t: TableInfo, alias: string) => (ROW_TRANSFORM[t.name] ?? ((a: string) => `to_jsonb(${a})`))(alias);
const nowMs = `(extract(epoch from clock_timestamp()) * 1000)::bigint`;

/** Creates the change log and one trigger per copied table. Safe to run at every start. */
export async function installChangeLog(db: Db): Promise<TableInfo[]> {
  await db.exec(`CREATE TABLE IF NOT EXISTS sync_outbox (
    tbl TEXT NOT NULL, pk TEXT NOT NULL, op TEXT NOT NULL, row JSONB, seq BIGINT NOT NULL,
    changed_at BIGINT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, last_error TEXT,
    PRIMARY KEY (tbl, pk))`);
  await db.exec('CREATE INDEX IF NOT EXISTS ix_sync_outbox_seq ON sync_outbox (seq)');
  await db.exec('CREATE SEQUENCE IF NOT EXISTS sync_outbox_seq');
  const tables = await syncedTables(db);
  for (const t of tables) {
    const fn = q(`pulse_sync_${t.name}`);
    await db.exec(`CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF current_setting('pulse.sync_skip', true) = 'on' THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN
    INSERT INTO sync_outbox (tbl, pk, op, row, seq, changed_at)
    VALUES (TG_TABLE_NAME, ${pkText(t, 'OLD')}, 'd', NULL, nextval('sync_outbox_seq'), ${nowMs})
    ON CONFLICT (tbl, pk) DO UPDATE SET op = 'd', row = NULL, seq = EXCLUDED.seq, changed_at = EXCLUDED.changed_at, tries = 0, last_error = NULL;
  ELSE
    INSERT INTO sync_outbox (tbl, pk, op, row, seq, changed_at)
    VALUES (TG_TABLE_NAME, ${pkText(t, 'NEW')}, 'u', ${rowJson(t, 'NEW')}, nextval('sync_outbox_seq'), ${nowMs})
    ON CONFLICT (tbl, pk) DO UPDATE SET op = 'u', row = EXCLUDED.row, seq = EXCLUDED.seq, changed_at = EXCLUDED.changed_at, tries = 0, last_error = NULL;
  END IF;
  RETURN NULL;
END $body$`);
    await db.exec(`DROP TRIGGER IF EXISTS pulse_sync ON ${q(t.name)}`);
    await db.exec(`CREATE TRIGGER pulse_sync AFTER INSERT OR UPDATE OR DELETE ON ${q(t.name)} FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  }
  return tables;
}

/** Stops recording changes (PULSE_DATABASE=off) and forgets what was waiting to be copied. */
export async function removeChangeLog(db: Db): Promise<boolean> {
  const had = await db.get<{ n: number }>("SELECT COUNT(*)::int AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'sync_outbox'");
  for (const t of await syncedTables(db)) {
    await db.exec(`DROP TRIGGER IF EXISTS pulse_sync ON ${q(t.name)}`);
    await db.exec(`DROP FUNCTION IF EXISTS ${q(`pulse_sync_${t.name}`)}()`);
  }
  await db.exec('DROP TABLE IF EXISTS sync_outbox');
  await db.run("DELETE FROM kv WHERE k LIKE 'sync\\_%'");
  return !!had?.n;
}

/** Queues every row of every copied table, for the first copy to a database. */
export async function queueEverything(db: Db, tables: TableInfo[]): Promise<number> {
  let n = 0;
  for (const t of tables) {
    n += await db.run(
      `INSERT INTO sync_outbox (tbl, pk, op, row, seq, changed_at)
       SELECT '${t.name}', ${pkText(t, 'x')}, 'u', ${rowJson(t, 'x')}, nextval('sync_outbox_seq'), ${nowMs} FROM ${q(t.name)} x
       ON CONFLICT (tbl, pk) DO NOTHING`,
    );
  }
  return n;
}

function upsertSql(t: TableInfo, cols: string[]): string {
  const list = cols.map(q).join(', ');
  const rest = cols.filter((c) => !t.pk.includes(c));
  const onConflict = rest.length ? `DO UPDATE SET ${rest.map((c) => `${q(c)} = EXCLUDED.${q(c)}`).join(', ')}` : 'DO NOTHING';
  return `INSERT INTO ${q(t.name)} (${list}) SELECT ${list} FROM jsonb_populate_recordset(NULL::${q(t.name)}, ?::jsonb) ON CONFLICT (${t.pk.map(q).join(', ')}) ${onConflict}`;
}

function deleteSql(t: TableInfo): string {
  const keys = t.pk.map(q).join(', ');
  return `DELETE FROM ${q(t.name)} WHERE (${keys}) IN (SELECT ${keys} FROM jsonb_populate_recordset(NULL::${q(t.name)}, ?::jsonb))`;
}

type OutboxRow = { tbl: string; pk: string; op: 'u' | 'd'; row: Record<string, unknown> | null; seq: number };

/** Writes one group of changes to the server in a single transaction: removals first, then rows. */
async function apply(server: Db, tables: Map<string, TableInfo>, serverCols: Map<string, Set<string>>, items: OutboxRow[]): Promise<void> {
  await server.tx(async (t) => {
    for (const op of ['d', 'u'] as const) {
      const byTable = new Map<string, OutboxRow[]>();
      for (const it of items) if (it.op === op) byTable.set(it.tbl, [...(byTable.get(it.tbl) ?? []), it]);
      for (const [name, rows] of byTable) {
        const info = tables.get(name);
        const have = serverCols.get(name);
        if (!info || !have) throw new Error(`table ${name} is missing on the database server`);
        if (op === 'd') {
          const keys = rows.map((r) => Object.fromEntries(info.pk.map((c, i) => [c, (JSON.parse(r.pk) as unknown[])[i]])));
          await t.run(deleteSql(info), [JSON.stringify(keys)]);
        } else {
          await t.run(upsertSql(info, info.cols.filter((c) => have.has(c))), [JSON.stringify(rows.map((r) => r.row))]);
        }
      }
    }
  });
}

/** What the local store keeps when it is rebuilt from the server (the server keeps everything). */
function restoreFilter(table: string, now: number, historyDays: number): string | null {
  const hist = now - historyDays * DAY;
  const month = now - 30 * DAY;
  switch (table) {
    case 'sessions':
      return null; // sign-ins are per machine
    case 'check_results':
      return `scheduled_at >= ${now - 2 * DAY}`;
    case 'hourly_aggregates':
      return `hour_start >= ${hist}`;
    case 'schedule_gaps':
      return `to_at >= ${month}`;
    case 'audit_events':
    case 'user_activity':
      return `at >= ${month}`;
    case 'delivery_attempts':
      return `at >= ${month}`;
    case 'notification_jobs':
      return `created_at >= ${month} OR state IN ('pending','failed','sending')`;
    case 'monitoring_faults':
      return `resolved_at IS NULL OR resolved_at >= ${month}`;
    case 'incidents':
      return `resolved_at IS NULL OR resolved_at >= ${hist}`;
    case 'incident_events':
      return `incident_id IN (SELECT id FROM incidents WHERE resolved_at IS NULL OR resolved_at >= ${hist})`;
    default:
      return 'TRUE';
  }
}

/**
 * Copies the server's rows into the local store; the server's version wins. Used when the local
 * store is new (first start on a fresh volume, or after the local folder was deleted).
 */
export async function restoreFromServer(local: Db, server: Db, now: number, historyDays: number, log?: Logger): Promise<{ rows: number; skipped: number }> {
  const tables = await syncedTables(local);
  const serverCols = await columnsOf(server);
  let rows = 0;
  let skipped = 0;
  for (const t of tables) {
    const where = restoreFilter(t.name, now, historyDays);
    if (!where || !serverCols.has(t.name)) continue;
    const cols = t.cols.filter((c) => serverCols.get(t.name)!.has(c));
    for (let offset = 0; ; offset += 1000) {
      const page = await server.all<{ r: Record<string, unknown> }>(`SELECT to_jsonb(x) AS r FROM ${q(t.name)} x WHERE ${where} ORDER BY ${t.pk.map((c) => `x.${q(c)}`).join(', ')} LIMIT 1000 OFFSET ${offset}`);
      if (!page.length) break;
      const write = async (batch: Record<string, unknown>[]) =>
        withoutSync(local, async (x) => {
          const json = JSON.stringify(batch);
          await x.run(upsertSql(t, cols), [json]);
          await x.run(`DELETE FROM sync_outbox WHERE tbl = '${t.name}' AND pk IN (SELECT ${pkText(t, 'r')} FROM jsonb_populate_recordset(NULL::${q(t.name)}, ?::jsonb) r)`, [json]).catch(() => 0);
        });
      const batch = page.map((p) => p.r);
      try {
        await write(batch);
        rows += batch.length;
      } catch {
        for (const one of batch) {
          try {
            await write([one]);
            rows++;
          } catch (e) {
            skipped++;
            log?.warn('database restore: row kept as it is locally', { table: t.name, problem: sanitizeText((e as Error).message, 160) });
          }
        }
      }
      if (page.length < 1000) break;
    }
  }
  return { rows, skipped };
}

async function columnsOf(db: Db): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  for (const r of await db.all<{ t: string; c: string }>('SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = current_schema()')) {
    out.set(r.t, (out.get(r.t) ?? new Set()).add(r.c));
  }
  return out;
}

export interface SyncStatus {
  enabled: boolean;
  /** Where the data is copied to, without user or password. */
  target: string | null;
  intervalSeconds: number;
  online: boolean | null;
  pending: number;
  stuck: number;
  oldestPendingAt: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastCopied: number;
  totalCopied: number;
  lastError: string | null;
  restorePending: boolean;
  running: boolean;
}

export interface SyncOptions {
  local: Db;
  /** Opens a fresh connection to the server; the copy closes it when it is done. */
  connect?: () => Promise<Db>;
  enabled: boolean;
  /** Identity of the server database (host, port, database, schema); a new one gets a full first copy. */
  target: string;
  intervalMs: number;
  restoreWaitMs: number;
  historyDays: number;
  log: Logger;
  now: () => number;
}

export class DatabaseSync {
  private timer: NodeJS.Timeout | undefined;
  private first: NodeJS.Timeout | undefined;
  private tables = new Map<string, TableInfo>();
  private serverReady = false;
  private running: Promise<void> | null = null;
  private st = { online: null as boolean | null, lastAttemptAt: 0, lastSuccessAt: 0, lastCopied: 0, totalCopied: 0, lastError: null as string | null, restorePending: false };
  /** Called after the local store was rebuilt from the server, so the running service reloads its settings. */
  onRestored: () => Promise<void> = async () => undefined;

  constructor(private o: SyncOptions) {}

  get enabled(): boolean {
    return this.o.enabled && !!this.o.connect;
  }

  /**
   * Prepares the local store before the service starts (after migrations, before the first-start
   * seed): installs or removes the change log, and on a new local store restores from the server.
   */
  async prepare(): Promise<void> {
    const { local, log } = this.o;
    if (!this.enabled) {
      if (await removeChangeLog(local)) log.info('database copy turned off: data stays on this machine only');
      return;
    }
    const fresh = !(await local.get('SELECT 1 AS x FROM config_entities LIMIT 1')) && !(await local.get('SELECT 1 AS x FROM incidents LIMIT 1'));
    for (const t of await installChangeLog(local)) this.tables.set(t.name, t);
    const known = (await local.get<{ v: string }>("SELECT v FROM kv WHERE k = 'sync_target'"))?.v;
    this.st.restorePending = (await local.get<{ v: string }>("SELECT v FROM kv WHERE k = 'sync_restore_pending'"))?.v === '1';
    if (fresh && known !== this.o.target) {
      const until = this.o.now() + this.o.restoreWaitMs;
      let restored = false;
      for (let attempt = 1; ; attempt++) {
        try {
          await this.withServer(async (server) => {
            const r = await restoreFromServer(local, server, this.o.now(), this.o.historyDays, log);
            log.success('local store restored from the database', { rows: r.rows, skipped: r.skipped });
          });
          restored = true;
          break;
        } catch (e) {
          this.st.lastError = sanitizeText((e as Error).message || String(e), 300);
          if (this.o.now() >= until) break;
          log.warn('database not reachable yet; waiting to restore the local store', { attempt, problem: this.st.lastError });
          await new Promise((r) => setTimeout(r, 5000));
        }
      }
      await this.setKv('sync_target', this.o.target);
      if (!restored) {
        this.st.restorePending = true;
        await this.setKv('sync_restore_pending', '1');
        log.warn('starting with an empty local store; settings saved in the database are loaded as soon as it can be reached', { problem: this.st.lastError });
      }
    } else if (known !== this.o.target) {
      const n = await queueEverything(local, [...this.tables.values()]);
      await this.setKv('sync_target', this.o.target);
      log.info('first copy to this database queued', { rows: n });
    }
  }

  start(): void {
    if (!this.enabled || this.timer) return;
    this.first = setTimeout(() => void this.run('start'), 15_000);
    this.timer = setInterval(() => void this.run('timer'), this.o.intervalMs);
    this.first.unref?.();
    this.timer.unref?.();
  }

  /** Last copy before the process stops; gives up after a few seconds. */
  async stop(): Promise<void> {
    clearTimeout(this.first);
    clearInterval(this.timer);
    this.timer = undefined;
    if (!this.enabled) return;
    await Promise.race([this.run('stop').catch(() => undefined), new Promise((r) => setTimeout(r, 10_000))]);
  }

  /** Copies what is waiting. Concurrent calls share one run. */
  run(_reason: string = 'manual'): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    if (!this.running) this.running = this.cycle().finally(() => (this.running = null));
    return this.running;
  }

  /** Runs fn against the server over a short-lived connection. */
  async withServer<T>(fn: (server: Db) => Promise<T>): Promise<T> {
    if (!this.o.connect) throw new Error('no database server is configured');
    const server = await this.o.connect();
    try {
      if (!this.serverReady) {
        await migrate(server, this.o.now());
        this.serverReady = true;
      }
      return await fn(server);
    } finally {
      await server.close().catch(() => undefined);
    }
  }

  private async cycle(): Promise<void> {
    const { local, log } = this.o;
    this.st.lastAttemptAt = this.o.now();
    let copied = 0;
    try {
      await this.withServer(async (server) => {
        if (this.st.restorePending) {
          const has = await server.get('SELECT 1 AS x FROM config_entities LIMIT 1');
          if (has) {
            const r = await restoreFromServer(local, server, this.o.now(), this.o.historyDays, log);
            log.success('settings and history loaded from the database', { rows: r.rows, skipped: r.skipped });
            await this.onRestored();
          }
          this.st.restorePending = false;
          await local.run("DELETE FROM kv WHERE k = 'sync_restore_pending'");
        }
        const serverCols = await columnsOf(server);
        for (let round = 0; round < 400; round++) {
          const items = await local.all<OutboxRow>(`SELECT tbl, pk, op, row, seq FROM sync_outbox WHERE tries < ${MAX_TRIES} ORDER BY seq LIMIT ${BATCH}`);
          if (!items.length) break;
          const done: OutboxRow[] = [];
          try {
            await apply(server, this.tables, serverCols, items);
            done.push(...items);
          } catch {
            // One bad row must not hold up the rest: try them one by one and set the failures aside.
            for (const it of items) {
              try {
                await apply(server, this.tables, serverCols, [it]);
                done.push(it);
              } catch (e) {
                await local.run('UPDATE sync_outbox SET tries = tries + 1, last_error = ? WHERE tbl = ? AND pk = ? AND seq = ?', [sanitizeText((e as Error).message, 300), it.tbl, it.pk, it.seq]);
              }
            }
          }
          if (done.length) {
            await local.run(
              'DELETE FROM sync_outbox o USING jsonb_to_recordset(?::jsonb) AS x(tbl text, pk text, seq bigint) WHERE o.tbl = x.tbl AND o.pk = x.pk AND o.seq = x.seq',
              [JSON.stringify(done.map((d) => ({ tbl: d.tbl, pk: d.pk, seq: d.seq })))],
            );
          }
          copied += done.length;
          if (items.length < BATCH || done.length === 0) break;
        }
      });
      if (this.st.online === false) log.success('database reachable again; waiting changes copied', { rows: copied });
      this.st.online = true;
      this.st.lastSuccessAt = this.o.now();
      this.st.lastError = null;
    } catch (e) {
      const msg = sanitizeText((e as Error).message || (e as { code?: string }).code || String(e), 300);
      if (this.st.online !== false) log.warn('database not reachable; changes are kept on this machine and copied later', { problem: msg });
      this.st.online = false;
      this.st.lastError = msg;
    }
    this.st.lastCopied = copied;
    this.st.totalCopied += copied;
  }

  async status(): Promise<SyncStatus> {
    const iso = (n: number) => (n ? new Date(n).toISOString() : null);
    let pending = 0;
    let stuck = 0;
    let oldest: number | null = null;
    if (this.enabled) {
      const r = await this.o.local.get<{ n: number; s: number; o: number | null }>(
        `SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE tries >= ${MAX_TRIES})::int AS s, MIN(changed_at) AS o FROM sync_outbox`,
      );
      pending = Number(r?.n ?? 0);
      stuck = Number(r?.s ?? 0);
      oldest = r?.o == null ? null : Number(r.o);
    }
    return {
      enabled: this.enabled,
      target: this.enabled ? this.o.target : null,
      intervalSeconds: Math.round(this.o.intervalMs / 1000),
      online: this.st.online,
      pending,
      stuck,
      oldestPendingAt: oldest == null ? null : new Date(oldest).toISOString(),
      lastAttemptAt: iso(this.st.lastAttemptAt),
      lastSuccessAt: iso(this.st.lastSuccessAt),
      lastCopied: this.st.lastCopied,
      totalCopied: this.st.totalCopied,
      lastError: this.st.lastError,
      restorePending: this.st.restorePending,
      running: !!this.running,
    };
  }

  /** Puts changes that failed five times back in the queue (after the cause was fixed). */
  async retryStuck(): Promise<number> {
    if (!this.enabled) return 0;
    return this.o.local.run(`UPDATE sync_outbox SET tries = 0 WHERE tries >= ${MAX_TRIES}`);
  }

  private async setKv(k: string, v: string): Promise<void> {
    await this.o.local.run('INSERT INTO kv (k, v, updated_at) VALUES (?,?,?) ON CONFLICT (k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at', [k, v, this.o.now()]);
  }
}

/** Display name of the copy target: host, port, database and schema, never the user or password. */
export function describeTarget(url: string, schema?: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.port ? `:${u.port}` : ''}${u.pathname}${schema ? ` (schema ${schema})` : ''}`;
  } catch {
    return `database${schema ? ` (schema ${schema})` : ''}`;
  }
}
