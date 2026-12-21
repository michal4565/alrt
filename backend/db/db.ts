import { mkdirSync } from 'node:fs';
import type { DatabaseSettings } from '../config/settings.js';
import { resolveTls, type TlsChoice } from './pgSsl.js';

export type Row = Record<string, unknown>;
export type Param = string | number | boolean | null | undefined;

/**
 * Minimal async PostgreSQL interface. Production connects to a PostgreSQL server; local mode and
 * tests use the same engine embedded in-process (PGlite), so there is one SQL dialect everywhere.
 * SQL is written with `?` placeholders (converted to $n). Timestamps are BIGINT epoch milliseconds.
 */
export interface Db {
  readonly dialect: 'postgres';
  /** 'server' (pooled connection) or 'embedded' (in-process, single connection). */
  readonly engine: 'server' | 'embedded';
  all<T = Row>(sql: string, params?: Param[]): Promise<T[]>;
  get<T = Row>(sql: string, params?: Param[]): Promise<T | undefined>;
  /** Returns the number of affected rows. */
  run(sql: string, params?: Param[]): Promise<number>;
  exec(sql: string): Promise<void>;
  /** Runs fn atomically. Inside fn, use only the passed handle. */
  tx<T>(fn: (t: Db) => Promise<T>): Promise<T>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

function normRow(r: Row): Row {
  const o: Row = {};
  for (const [k, v] of Object.entries(r)) o[k] = typeof v === 'bigint' ? Number(v) : v;
  return o;
}

function normParams(params: Param[] = []): (string | number | null)[] {
  return params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));
}

/** Low-level single connection used by SerialDb. */
interface Conn {
  all(sql: string, params: (string | number | null)[]): Promise<Row[]>;
  run(sql: string, params: (string | number | null)[]): Promise<number>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

/** Serializes access to a single connection; transactions hold the lock until commit. */
class SerialDb implements Db {
  private queue: Promise<unknown> = Promise.resolve();
  readonly dialect = 'postgres' as const;
  readonly engine = 'embedded' as const;
  constructor(private conn: Conn) {}
  private lock<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  }
  all<T = Row>(sql: string, params?: Param[]) {
    return this.lock(async () => (await this.conn.all(sql, normParams(params))).map(normRow) as T[]);
  }
  async get<T = Row>(sql: string, params?: Param[]) {
    return (await this.all<T>(sql, params))[0];
  }
  run(sql: string, params?: Param[]) {
    return this.lock(() => this.conn.run(sql, normParams(params)));
  }
  exec(sql: string) {
    return this.lock(() => this.conn.exec(sql));
  }
  tx<T>(fn: (t: Db) => Promise<T>): Promise<T> {
    return this.lock(async () => {
      await this.conn.exec('BEGIN');
      try {
        const r = await fn(new DirectDb(this.conn));
        await this.conn.exec('COMMIT');
        return r;
      } catch (e) {
        await this.conn.exec('ROLLBACK');
        throw e;
      }
    });
  }
  async ping() {
    try {
      await this.all('SELECT 1 AS ok');
      return true;
    } catch {
      return false;
    }
  }
  close() {
    return this.lock(() => this.conn.close());
  }
}

/** Handle used inside an open transaction (no locking; nested tx joins the outer one). */
class DirectDb implements Db {
  readonly dialect = 'postgres' as const;
  readonly engine = 'embedded' as const;
  constructor(private conn: Conn) {}
  async all<T = Row>(sql: string, params?: Param[]) {
    return (await this.conn.all(sql, normParams(params))).map(normRow) as T[];
  }
  async get<T = Row>(sql: string, params?: Param[]) {
    return (await this.all<T>(sql, params))[0];
  }
  run(sql: string, params?: Param[]) {
    return this.conn.run(sql, normParams(params));
  }
  exec(sql: string) {
    return this.conn.exec(sql);
  }
  tx<T>(fn: (t: Db) => Promise<T>): Promise<T> {
    return fn(this);
  }
  async ping() {
    return true;
  }
  async close() {}
}

export function toPgSql(sql: string): string {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

// ---------------------------------------------------------------- PostgreSQL

/** Anything with a pg-compatible query(): node-postgres Client/PoolClient or PGlite (tests). */
export interface PgQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: Row[]; rowCount?: number | null; affectedRows?: number }>;
}

/** Single-connection Postgres over an embedded engine (PGlite). */
export function pgSingle(client: PgQueryable & { close?: () => Promise<void> }): Db {
  const conn: Conn = {
    async all(sql, params) {
      return (await client.query(toPgSql(sql), params)).rows;
    },
    async run(sql, params) {
      const r = await client.query(toPgSql(sql), params);
      return Number(r.rowCount ?? r.affectedRows ?? 0);
    },
    async exec(sql) {
      await (client as unknown as { exec?: (s: string) => Promise<unknown> }).exec?.(sql) ?? (await client.query(sql));
    },
    async close() {
      await client.close?.();
    },
  };
  return new SerialDb(conn);
}

/**
 * Embedded PostgreSQL (PGlite, WebAssembly build of PostgreSQL) persisted to a local directory.
 * Used in local mode so a workstation needs no database server; data survives restarts.
 */
export async function openEmbeddedPostgres(dataDir?: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  if (dataDir) mkdirSync(dataDir, { recursive: true });
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  await pg.waitReady;
  return pgSingle(pg as unknown as PgQueryable & { close: () => Promise<void> });
}

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

export type PostgresOptions = {
  password?: string;
  /** Schema, role and TLS settings (POSTGRES_SCHEMA, POSTGRES_SET_ROLE, DATABASE_SSL, POSTGRES_SSL_*). */
  database?: DatabaseSettings;
  /** Platform CA bundle (PULSE_CA_FILE), trusted for the database when POSTGRES_SSL_CA_FILE is not set. */
  ca?: string;
  max?: number;
  /** Called once with the TLS decision so it can be logged. */
  onTls?: (tls: TlsChoice) => void;
};

/** Pooled PostgreSQL for production. Each transaction uses a dedicated pool client. */
export async function openPostgres(url: string, opts: PostgresOptions = {}): Promise<Db> {
  const pg = (await import('pg')).default;
  pg.types.setTypeParser(20, (v: string) => Number(v)); // int8
  pg.types.setTypeParser(1700, (v: string) => Number(v)); // numeric
  const d: DatabaseSettings = opts.database ?? { sslMode: '', sslCheckIdentity: true, sslVerify: 'auto' };
  const tls = await resolveTls(d, opts.ca, async (ssl) => {
    const probe = new pg.Client({ connectionString: url, password: opts.password, ssl, connectionTimeoutMillis: 8000 });
    probe.on('error', () => undefined);
    try {
      await probe.connect();
    } finally {
      await probe.end().catch(() => undefined);
    }
  });
  opts.onTls?.(tls);
  const pool = new pg.Pool({
    connectionString: url,
    password: opts.password,
    max: opts.max ?? 5,
    connectionTimeoutMillis: 8000,
    idleTimeoutMillis: 30000,
    keepAlive: true,
    ssl: tls.ssl,
  });
  pool.on('error', () => undefined); // idle client errors surface through readiness
  if (d.schema) {
    // Create the schema if the account may; otherwise it must already exist (made by the DBA).
    const c = await pool.connect();
    try {
      if (d.setRole) await c.query(`SET ROLE ${ident(d.setRole)}`);
      await c.query(`CREATE SCHEMA IF NOT EXISTS ${ident(d.schema)}`).catch(() => undefined);
    } finally {
      c.release(true);
    }
  }
  if (d.schema || d.setRole) {
    // Every new connection switches role and schema before it serves a query (queries queue behind this).
    const setup = [d.setRole ? `SET ROLE ${ident(d.setRole)}` : '', d.schema ? `SET search_path TO ${ident(d.schema)}` : ''].filter(Boolean).join('; ');
    pool.on('connect', (client) => {
      client.query(setup).catch(() => undefined);
    });
  }
  const make = (q: PgQueryable): Db => {
    const self: Db = {
      dialect: 'postgres',
      engine: 'server',
      async all<T = Row>(sql: string, params?: Param[]) {
        return (await q.query(toPgSql(sql), normParams(params))).rows.map(normRow) as T[];
      },
      async get<T = Row>(sql: string, params?: Param[]) {
        return (await self.all<T>(sql, params))[0];
      },
      async run(sql, params) {
        return Number((await q.query(toPgSql(sql), normParams(params))).rowCount ?? 0);
      },
      async exec(sql) {
        await q.query(sql);
      },
      async tx<T>(fn: (t: Db) => Promise<T>): Promise<T> {
        if (q !== (pool as unknown)) return fn(self);
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const inner = make(client as unknown as PgQueryable);
          inner.tx = (f) => f(inner);
          const r = await fn(inner);
          await client.query('COMMIT');
          return r;
        } catch (e) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw e;
        } finally {
          client.release();
        }
      },
      async ping() {
        try {
          await q.query('SELECT 1');
          return true;
        } catch {
          return false;
        }
      },
      async close() {
        await pool.end();
      },
    };
    return self;
  };
  return make(pool as unknown as PgQueryable);
}
