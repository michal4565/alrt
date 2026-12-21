import { randomBytes, randomUUID } from 'node:crypto';
import { ruleMatches, type ResolvedCheck, type RuntimeCatalog } from '../config/catalog.js';
import type { Db } from '../db/db.js';
import { sanitizeText } from '../util/sanitize.js';

export const newId = () => randomUUID();

export function incidentId(now: number): string {
  return `INC-${new Date(now).toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(3).toString('hex').toUpperCase()}`;
}

// ---------------------------------------------------------------- suppressions

export interface Selector {
  checkIds?: string[];
  environment?: string;
  cluster?: string;
  service?: string;
  owner?: string;
}

export interface SuppressionRow {
  id: string;
  kind: 'silence' | 'maintenance';
  selector: string;
  starts_at: number;
  ends_at: number;
  actor: string;
  reason: string;
  created_at: number;
  cancelled_at: number | null;
  cancelled_by: string | null;
}

export function selectorMatches(sel: Selector, c: ResolvedCheck): boolean {
  if (sel.checkIds?.length && !sel.checkIds.includes(c.id)) return false;
  if (sel.environment && sel.environment !== c.environment) return false;
  if (sel.cluster && sel.cluster !== c.cluster) return false;
  if (sel.service && sel.service !== c.service) return false;
  if (sel.owner && sel.owner !== c.owner) return false;
  return Boolean(sel.checkIds?.length || sel.environment || sel.cluster || sel.service || sel.owner);
}

export async function activeSuppressions(db: Db, now: number): Promise<SuppressionRow[]> {
  return db.all<SuppressionRow>('SELECT * FROM suppressions WHERE cancelled_at IS NULL AND starts_at <= ? AND ends_at > ?', [now, now]);
}

/** Silences and maintenance windows both hold notifications; only maintenance excludes results from availability. */
export function suppressionFor(rows: SuppressionRow[], c: ResolvedCheck): { notify: boolean; maintenance: boolean; ids: string[] } {
  const hits = rows.filter((r) => selectorMatches(JSON.parse(r.selector) as Selector, c));
  return { notify: hits.length === 0, maintenance: hits.some((h) => h.kind === 'maintenance'), ids: hits.map((h) => h.id) };
}

// ---------------------------------------------------------------- audit

export interface Actor {
  id: string;
  role: 'viewer' | 'operator' | 'admin' | 'system';
  /** Sign-in session, when the person signed in with a user ID and password. */
  session?: string;
}

export async function audit(db: Db, at: number, actor: Actor, action: string, target: string | null, detail: Record<string, unknown> = {}, correlationId?: string): Promise<void> {
  const safe: Record<string, string> = {};
  for (const [k, v] of Object.entries(detail)) safe[k] = sanitizeText(typeof v === 'string' ? v : JSON.stringify(v), 500);
  await db.run('INSERT INTO audit_events (id, at, actor, actor_role, action, target, detail, correlation_id) VALUES (?,?,?,?,?,?,?,?)', [
    newId(),
    at,
    sanitizeText(actor.id, 120),
    actor.role,
    action,
    target,
    JSON.stringify(safe),
    correlationId ?? null,
  ]);
}

// ---------------------------------------------------------------- monitoring faults (Pulse's own health, never routed through dependency incidents)

export async function openFault(db: Db, kind: string, checkId: string | null, detail: string, now: number): Promise<boolean> {
  const existing = await db.get<{ id: string }>(
    'SELECT id FROM monitoring_faults WHERE kind = ? AND resolved_at IS NULL AND ' + (checkId ? 'check_id = ?' : 'check_id IS NULL'),
    checkId ? [kind, checkId] : [kind],
  );
  if (existing) {
    await db.run('UPDATE monitoring_faults SET last_seen_at = ?, detail = ? WHERE id = ?', [now, sanitizeText(detail), existing.id]);
    return false;
  }
  await db.run('INSERT INTO monitoring_faults (id, kind, check_id, opened_at, last_seen_at, detail) VALUES (?,?,?,?,?,?)', [newId(), kind, checkId, now, now, sanitizeText(detail)]);
  return true;
}

export async function resolveFault(db: Db, kind: string, checkId: string | null, now: number): Promise<void> {
  await db.run('UPDATE monitoring_faults SET resolved_at = ? WHERE kind = ? AND resolved_at IS NULL AND ' + (checkId ? 'check_id = ?' : 'check_id IS NULL'), checkId ? [now, kind, checkId] : [now, kind]);
}

// ---------------------------------------------------------------- recipients

function splitEmails(v: string | undefined): string[] {
  return (v ?? '')
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter((s) => /^[^@\s]+@[^@\s]+$/.test(s));
}

export function groupRecipients(rc: RuntimeCatalog, group: string, env: NodeJS.ProcessEnv): string[] {
  const g = rc.notificationGroups[group];
  if (!g) return [];
  return [...new Set([...(g.to ?? []), ...splitEmails(g.toEnv ? env[g.toEnv] : undefined)])];
}

export function ownerRecipients(rc: RuntimeCatalog, owner: string, env: NodeJS.ProcessEnv): string[] {
  const o = rc.owners[owner];
  if (!o) return [];
  return [...new Set([...(o.email ?? []), ...splitEmails(o.emailEnv ? env[o.emailEnv] : undefined)])];
}

/** Target groups are group names; "owner:<name>" addresses a check owner. */
export function resolveTargets(rc: RuntimeCatalog, targets: string[], env: NodeJS.ProcessEnv): string[] {
  const out = new Set<string>();
  for (const t of targets) {
    const list = t.startsWith('owner:') ? ownerRecipients(rc, t.slice(6), env) : groupRecipients(rc, t, env);
    list.forEach((e) => out.add(e.toLowerCase()));
  }
  return [...out].sort();
}

export interface Route {
  /** Targets for open, reminder and recovery messages (contact point names and "owner:<team>"). */
  notify: string[];
  /** Contact points added when the escalation timer fires (never repeats a notify target). */
  escalate: string[];
  /** Routing rules that matched, for display and the incident record. */
  rules: string[];
}

/**
 * Who is emailed about a monitor: its own contact point, its owner (unless turned off), and every
 * enabled routing rule whose matchers accept it. Escalation targets come from the rules and from the
 * contact point's escalateTo.
 */
export function routeFor(rc: RuntimeCatalog, check: ResolvedCheck): Route {
  const notify = new Set<string>();
  const escalate = new Set<string>();
  const rules: string[] = [];
  if (check.notifyGroup) {
    notify.add(check.notifyGroup);
    const esc = rc.notificationGroups[check.notifyGroup]?.escalateTo;
    if (esc) escalate.add(esc);
  }
  for (const r of rc.routingRules) {
    if (!r.enabled || !ruleMatches(r, check)) continue;
    rules.push(r.id);
    r.notify.forEach((g) => notify.add(g));
    r.escalateTo.forEach((g) => escalate.add(g));
  }
  if (check.notifyOwner !== false && check.owner) notify.add(`owner:${check.owner}`);
  for (const g of notify) escalate.delete(g);
  return { notify: [...notify], escalate: [...escalate], rules };
}
