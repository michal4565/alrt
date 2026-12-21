import YAML from 'yaml';
import type { Db } from '../db/db.js';
import { audit, newId, type Actor } from '../engine/support.js';
import { CatalogError, DEFAULT_POLICIES, resolveCatalog, validateCatalog, type Mode, type ResolveOptions, type RuntimeCatalog, type ValidationIssue } from './catalog.js';
import { importanceLevels } from './schema.js';

/**
 * Managed configuration. PostgreSQL is the source of truth for what Pulse monitors and who it
 * emails. Each monitor, policy, contact point, owner, auth profile and routing rule is one row,
 * versioned for optimistic locking, soft-deleted, and recorded in config_history.
 *
 * Every change is validated against the whole configuration before it is written: a change that
 * would leave the configuration invalid (for example, deleting a contact point still in use) is
 * refused with the list of problems, and nothing is written.
 */

export const ENTITY_KINDS = ['settings', 'policy', 'contact', 'owner', 'auth', 'route', 'monitor'] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

export interface EntityRow {
  kind: EntityKind;
  id: string;
  body: string;
  version: number;
  created_at: number;
  created_by: string;
  updated_at: number;
  updated_by: string;
  deleted_at: number | null;
  deleted_by: string | null;
}

export interface Entity<T = Record<string, unknown>> {
  kind: EntityKind;
  id: string;
  version: number;
  body: T;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  updatedBy: string;
  deletedAt: number | null;
  deletedBy: string | null;
}

export interface ConfigOp {
  kind: EntityKind;
  id: string;
  action: 'put' | 'delete';
  body?: unknown;
  /** Version the caller last read; omitted for new entities. A mismatch is a conflict. */
  ifVersion?: number;
}

export interface ApplyResult {
  catalog: RuntimeCatalog;
  changes: { kind: EntityKind; id: string; action: 'create' | 'update' | 'delete'; version: number; before: Record<string, unknown> | null; after: Record<string, unknown> | null }[];
  issues: ValidationIssue[];
}

export class ConfigConflict extends Error {}
export class ConfigNotFound extends Error {}

const ID = /^[a-z0-9][a-z0-9._-]{1,79}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const PROTECTED: EntityKind[] = ['settings', 'policy'];

function parse(row: EntityRow): Entity {
  return {
    kind: row.kind,
    id: row.id,
    version: Number(row.version),
    body: JSON.parse(row.body) as Record<string, unknown>,
    createdAt: Number(row.created_at),
    createdBy: row.created_by,
    updatedAt: Number(row.updated_at),
    updatedBy: row.updated_by,
    deletedAt: row.deleted_at == null ? null : Number(row.deleted_at),
    deletedBy: row.deleted_by,
  };
}

/** Assembles the catalog definition (the YAML shape) from live rows. */
export function definitionFrom(rows: EntityRow[]): Record<string, unknown> {
  const live = rows.filter((r) => r.deleted_at == null).sort((a, b) => Number(a.created_at) - Number(b.created_at) || a.id.localeCompare(b.id));
  const of = (k: EntityKind) => live.filter((r) => r.kind === k).map((r) => [r.id, JSON.parse(r.body) as Record<string, unknown>] as const);
  const general = (of('settings').find(([id]) => id === 'general')?.[1] ?? {}) as { environment?: string; network?: unknown };
  return {
    version: 1,
    environment: general.environment,
    network: general.network ?? { allowedHosts: [] },
    policies: Object.fromEntries(of('policy')),
    authProfiles: Object.fromEntries(of('auth')),
    owners: Object.fromEntries(of('owner')),
    notificationGroups: Object.fromEntries(of('contact')),
    routingRules: of('route').map(([id, b]) => ({ ...b, id })),
    checks: of('monitor').map(([id, b]) => ({ ...b, id })),
  };
}

/** Splits a catalog definition into entities (inverse of definitionFrom). */
export function entitiesFrom(def: Record<string, unknown>): { kind: EntityKind; id: string; body: Record<string, unknown> }[] {
  const out: { kind: EntityKind; id: string; body: Record<string, unknown> }[] = [];
  const rec = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, Record<string, unknown>>) : {});
  out.push({ kind: 'settings', id: 'general', body: { environment: def.environment, network: def.network ?? { allowedHosts: [] } } });
  const pol = rec(def.policies);
  for (const imp of importanceLevels) out.push({ kind: 'policy', id: imp, body: { ...DEFAULT_POLICIES[imp], ...(pol[imp] ?? {}) } });
  for (const [id, b] of Object.entries(rec(def.authProfiles))) out.push({ kind: 'auth', id, body: b });
  for (const [id, b] of Object.entries(rec(def.owners))) out.push({ kind: 'owner', id, body: b });
  for (const [id, b] of Object.entries(rec(def.notificationGroups))) out.push({ kind: 'contact', id, body: b });
  for (const r of (def.routingRules as Record<string, unknown>[] | undefined) ?? []) out.push({ kind: 'route', id: String(r.id), body: r });
  for (const c of (def.checks as Record<string, unknown>[] | undefined) ?? []) out.push({ kind: 'monitor', id: String(c.id), body: c });
  return out;
}

export class ConfigStore {
  constructor(
    private db: Db,
    private env: NodeJS.ProcessEnv,
    private mode: Mode,
    private opts: ResolveOptions = {},
  ) {}

  async isEmpty(): Promise<boolean> {
    return !(await this.db.get("SELECT 1 AS x FROM config_entities WHERE kind = 'settings' AND id = 'general'"));
  }

  /** Loads a catalog definition into empty tables (first start). Refuses an invalid definition. */
  async seed(def: Record<string, unknown>, actor: Actor, now: number, note = 'initial monitor configuration'): Promise<RuntimeCatalog> {
    const v = validateCatalog(def);
    if (!v.catalog) throw new CatalogError(v.issues);
    return this.db.tx(async (t) => {
      await t.all('SELECT pg_advisory_xact_lock(4242002)');
      if (await t.get("SELECT 1 AS x FROM config_entities WHERE kind = 'settings' AND id = 'general'")) return this.buildWith(t);
      const rc = this.resolve(entitiesFrom(def).map((e) => this.row(e.kind, e.id, e.body, 1, now, actor.id)));
      for (const e of entitiesFrom(def)) {
        await t.run('INSERT INTO config_entities (kind, id, body, version, created_at, created_by, updated_at, updated_by) VALUES (?,?,?,?,?,?,?,?)', [e.kind, e.id, JSON.stringify(e.body), 1, now, actor.id, now, actor.id]);
        await t.run('INSERT INTO config_history (id, at, actor, kind, entity_id, action, version, body, note, revision_id) VALUES (?,?,?,?,?,?,?,?,?,?)', [newId(), now, actor.id, e.kind, e.id, 'seed', 1, JSON.stringify(e.body), note, rc.revisionId]);
      }
      await audit(t, now, actor, 'config.seed', null, { note, entities: entitiesFrom(def).length });
      await this.recordRevision(t, rc, now);
      return rc;
    });
  }

  /** Builds the runtime catalog from the database. */
  async build(): Promise<RuntimeCatalog> {
    return this.buildWith(this.db);
  }

  private async buildWith(t: Db): Promise<RuntimeCatalog> {
    return this.resolve(await t.all<EntityRow>('SELECT * FROM config_entities'));
  }

  private resolve(rows: EntityRow[]): RuntimeCatalog {
    const def = definitionFrom(rows);
    const v = validateCatalog(def);
    if (!v.catalog) throw new CatalogError(v.issues);
    const rc = resolveCatalog(v.catalog, this.env, this.mode, this.opts);
    rc.issues.unshift(...v.issues);
    return rc;
  }

  private row(kind: EntityKind, id: string, body: unknown, version: number, now: number, actor: string, prev?: EntityRow): EntityRow {
    return {
      kind,
      id,
      body: JSON.stringify(body),
      version,
      created_at: prev?.created_at ?? now,
      created_by: prev?.created_by ?? actor,
      updated_at: now,
      updated_by: actor,
      deleted_at: null,
      deleted_by: null,
    };
  }

  async definition(): Promise<Record<string, unknown>> {
    return definitionFrom(await this.db.all<EntityRow>('SELECT * FROM config_entities'));
  }

  async exportYaml(): Promise<string> {
    const def = await this.definition();
    return `# Orion Pulse configuration export (${new Date().toISOString()}). Import with POST /api/v1/config/import.\n` + YAML.stringify(def, { lineWidth: 0 });
  }

  async list(kind: EntityKind, includeDeleted = false): Promise<Entity[]> {
    const rows = await this.db.all<EntityRow>(`SELECT * FROM config_entities WHERE kind = ? ${includeDeleted ? '' : 'AND deleted_at IS NULL'} ORDER BY id`, [kind]);
    return rows.map(parse);
  }

  async get(kind: EntityKind, id: string): Promise<Entity | null> {
    const r = await this.db.get<EntityRow>('SELECT * FROM config_entities WHERE kind = ? AND id = ?', [kind, id]);
    return r ? parse(r) : null;
  }

  async history(filter: { kind?: string; id?: string; limit?: number; offset?: number } = {}) {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.kind) {
      where.push('kind = ?');
      params.push(filter.kind);
    }
    if (filter.id) {
      where.push('entity_id = ?');
      params.push(filter.id);
    }
    const rows = await this.db.all<{ id: string; at: number; actor: string; kind: string; entity_id: string; action: string; version: number; body: string | null; note: string | null; revision_id: string | null }>(
      `SELECT * FROM config_history ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY at DESC, version DESC LIMIT ? OFFSET ?`,
      [...params, filter.limit ?? 100, filter.offset ?? 0],
    );
    return rows.map((r) => ({ ...r, body: r.body ? (JSON.parse(r.body) as unknown) : null }));
  }

  /**
   * Applies changes atomically. Every op is checked for version conflicts, then the resulting
   * configuration is validated as a whole. With dryRun, nothing is written.
   */
  async apply(actor: Actor, ops: ConfigOp[], now: number, opts: { note?: string; dryRun?: boolean } = {}): Promise<ApplyResult> {
    if (!ops.length) throw new ConfigConflict('no changes');
    return this.db.tx(async (t) => {
      await t.all('SELECT pg_advisory_xact_lock(4242002)');
      const rows = await t.all<EntityRow>('SELECT * FROM config_entities');
      const map = new Map(rows.map((r) => [`${r.kind}/${r.id}`, r]));
      const changes: ApplyResult['changes'] = [];
      for (const op of ops) {
        if (!ENTITY_KINDS.includes(op.kind)) throw new ConfigNotFound(`unknown configuration kind "${op.kind}"`);
        const idRule = op.kind === 'monitor' || op.kind === 'route' ? ID : NAME;
        if (!idRule.test(op.id)) throw new ConfigConflict(`invalid id "${op.id}": use letters, digits, ".", "_" or "-" (monitor and rule ids: lowercase)`);
        const key = `${op.kind}/${op.id}`;
        const prev = map.get(key);
        const live = prev && prev.deleted_at == null ? prev : undefined;
        if (op.ifVersion !== undefined && (live?.version ?? 0) !== op.ifVersion) {
          throw new ConfigConflict(`${op.kind} "${op.id}" was changed by ${prev?.updated_by ?? 'someone else'} since you opened it; reload and apply your change again`);
        }
        if (op.action === 'put') {
          if (op.body === null || typeof op.body !== 'object' || Array.isArray(op.body)) throw new ConfigConflict('body must be an object');
          if (prev?.deleted_at != null && op.kind === 'monitor') throw new ConfigConflict(`id "${op.id}" belonged to a deleted monitor whose history is kept; choose a new id`);
          if (!live && PROTECTED.includes(op.kind)) throw new ConfigNotFound(`${op.kind} "${op.id}" does not exist`);
          const body = { ...(op.body as Record<string, unknown>) };
          if (op.kind === 'monitor' || op.kind === 'route') body.id = op.id;
          if (op.kind === 'settings' && live) body.environment = (JSON.parse(live.body) as { environment?: string }).environment; // the environment of a database never changes
          const next = this.row(op.kind, op.id, body, (prev?.version ?? 0) + 1, now, actor.id, live);
          if (live && live.body === next.body) continue;
          map.set(key, next);
          changes.push({ kind: op.kind, id: op.id, action: live ? 'update' : 'create', version: next.version, before: live ? (JSON.parse(live.body) as Record<string, unknown>) : null, after: body });
        } else {
          if (!live) throw new ConfigNotFound(`${op.kind} "${op.id}" does not exist`);
          if (PROTECTED.includes(op.kind)) throw new ConfigConflict(`${op.kind} entries cannot be deleted`);
          map.set(key, { ...live, version: live.version + 1, updated_at: now, updated_by: actor.id, deleted_at: now, deleted_by: actor.id });
          changes.push({ kind: op.kind, id: op.id, action: 'delete', version: live.version + 1, before: JSON.parse(live.body) as Record<string, unknown>, after: null });
        }
      }
      const rc = this.resolve([...map.values()]);
      if (opts.dryRun || !changes.length) return { catalog: rc, changes, issues: rc.issues };
      for (const c of changes) {
        const r = map.get(`${c.kind}/${c.id}`)!;
        await t.run(
          `INSERT INTO config_entities (kind, id, body, version, created_at, created_by, updated_at, updated_by, deleted_at, deleted_by) VALUES (?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT (kind, id) DO UPDATE SET body = excluded.body, version = excluded.version, created_at = excluded.created_at, created_by = excluded.created_by,
             updated_at = excluded.updated_at, updated_by = excluded.updated_by, deleted_at = excluded.deleted_at, deleted_by = excluded.deleted_by`,
          [r.kind, r.id, r.body, r.version, r.created_at, r.created_by, r.updated_at, r.updated_by, r.deleted_at, r.deleted_by],
        );
        await t.run('INSERT INTO config_history (id, at, actor, kind, entity_id, action, version, body, note, revision_id) VALUES (?,?,?,?,?,?,?,?,?,?)', [
          newId(),
          now,
          actor.id,
          c.kind,
          c.id,
          c.action,
          c.version,
          c.after ? JSON.stringify(c.after) : null,
          opts.note ?? null,
          rc.revisionId,
        ]);
        await audit(t, now, actor, `config.${c.kind}.${c.action}`, `${c.kind}:${c.id}`, { version: c.version, note: opts.note ?? '' });
      }
      await this.recordRevision(t, rc, now);
      return { catalog: rc, changes, issues: rc.issues };
    });
  }

  /** Imports a full definition: merge (add/update only) or replace (also delete what is missing). */
  async importDefinition(actor: Actor, def: Record<string, unknown>, now: number, opts: { replace?: boolean; dryRun?: boolean; note?: string } = {}): Promise<ApplyResult> {
    const incoming = entitiesFrom(def);
    const ops: ConfigOp[] = incoming.map((e) => ({ kind: e.kind, id: e.id, action: 'put', body: e.body }));
    if (opts.replace) {
      const keep = new Set(incoming.map((e) => `${e.kind}/${e.id}`));
      for (const r of await this.db.all<EntityRow>('SELECT kind, id FROM config_entities WHERE deleted_at IS NULL')) {
        if (!PROTECTED.includes(r.kind) && !keep.has(`${r.kind}/${r.id}`)) ops.push({ kind: r.kind, id: r.id, action: 'delete' });
      }
    }
    return this.apply(actor, ops, now, { note: opts.note ?? (opts.replace ? 'import (replace)' : 'import (merge)'), dryRun: opts.dryRun });
  }

  private async recordRevision(t: Db, rc: RuntimeCatalog, now: number): Promise<void> {
    await t.run('INSERT INTO config_revisions (id, loaded_at, environment, check_count, summary) VALUES (?,?,?,?,?) ON CONFLICT (id) DO NOTHING', [
      rc.revisionId,
      now,
      rc.environment,
      rc.checks.length,
      JSON.stringify({ enabled: rc.checks.filter((c) => c.enabled).length, warnings: rc.issues.filter((i) => i.severity === 'warning').length }),
    ]);
  }
}
