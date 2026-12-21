import type { Db } from './db.js';

/**
 * Forward-only PostgreSQL migrations (server or embedded). Timestamps are BIGINT UTC epoch
 * milliseconds. Never edit an applied migration; add a new one.
 */
export const MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: '001_initial',
    sql: `
CREATE TABLE config_revisions (
  id TEXT PRIMARY KEY, loaded_at BIGINT NOT NULL, environment TEXT NOT NULL,
  check_count INTEGER NOT NULL, summary TEXT NOT NULL
);
CREATE TABLE check_state (
  check_id TEXT PRIMARY KEY,
  next_due_at BIGINT, last_slot_at BIGINT, first_seen_at BIGINT,
  last_result_at BIGINT, last_outcome TEXT, last_reason TEXT,
  last_success_at BIGINT, last_failure_at BIGINT, streak_started_at BIGINT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  consecutive_slow INTEGER NOT NULL DEFAULT 0,
  consecutive_ok INTEGER NOT NULL DEFAULT 0,
  open_incident_id TEXT, deferred_until BIGINT, last_manual_at BIGINT,
  updated_at BIGINT NOT NULL
);
CREATE TABLE check_results (
  id TEXT PRIMARY KEY, check_id TEXT NOT NULL, kind TEXT NOT NULL,
  scheduled_at BIGINT NOT NULL, started_at BIGINT NOT NULL, duration_ms INTEGER NOT NULL,
  outcome TEXT NOT NULL, http_status INTEGER, reason_code TEXT NOT NULL, reason_class TEXT,
  detail TEXT, observed TEXT, attempts INTEGER NOT NULL DEFAULT 1,
  in_maintenance INTEGER NOT NULL DEFAULT 0,
  correlation_id TEXT NOT NULL, revision_id TEXT NOT NULL, actor TEXT
);
CREATE UNIQUE INDEX ux_results_slot ON check_results (check_id, kind, scheduled_at);
CREATE INDEX ix_results_time ON check_results (scheduled_at);
CREATE TABLE schedule_gaps (
  id TEXT PRIMARY KEY, check_id TEXT NOT NULL, from_at BIGINT NOT NULL, to_at BIGINT NOT NULL,
  missed INTEGER NOT NULL, reason TEXT NOT NULL, recorded_at BIGINT NOT NULL
);
CREATE INDEX ix_gaps_check ON schedule_gaps (check_id, from_at);
CREATE TABLE hourly_aggregates (
  check_id TEXT NOT NULL, hour_start BIGINT NOT NULL,
  expected INTEGER NOT NULL, completed INTEGER NOT NULL, valid INTEGER NOT NULL,
  slow INTEGER NOT NULL, failed INTEGER NOT NULL, errors INTEGER NOT NULL, maintenance INTEGER NOT NULL,
  p95_ms INTEGER, avg_ms INTEGER,
  PRIMARY KEY (check_id, hour_start)
);
CREATE TABLE incidents (
  id TEXT PRIMARY KEY, check_id TEXT NOT NULL, environment TEXT NOT NULL, cluster TEXT NOT NULL,
  service TEXT NOT NULL, operation TEXT NOT NULL, importance TEXT NOT NULL,
  kind TEXT NOT NULL, state TEXT NOT NULL,
  first_failure_at BIGINT NOT NULL, opened_at BIGINT NOT NULL, last_failure_at BIGINT,
  last_success_before BIGINT,
  acknowledged_at BIGINT, acknowledged_by TEXT, resolved_at BIGINT,
  reason_code TEXT, reason_class TEXT, detail TEXT, expected TEXT, observed TEXT,
  revision_id TEXT NOT NULL, notified_groups TEXT NOT NULL DEFAULT '[]',
  open_notified INTEGER NOT NULL DEFAULT 0,
  next_reminder_at BIGINT, escalate_at BIGINT, escalated_at BIGINT,
  failed_checks INTEGER NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL
);
CREATE INDEX ix_incidents_check ON incidents (check_id, opened_at);
CREATE INDEX ix_incidents_state ON incidents (state, opened_at);
CREATE TABLE incident_events (
  id TEXT PRIMARY KEY, incident_id TEXT NOT NULL, at BIGINT NOT NULL,
  type TEXT NOT NULL, actor TEXT, detail TEXT
);
CREATE INDEX ix_incident_events ON incident_events (incident_id, at);
CREATE TABLE notification_jobs (
  id TEXT PRIMARY KEY, incident_id TEXT, event TEXT NOT NULL,
  target_groups TEXT NOT NULL, recipients TEXT NOT NULL, dedupe_key TEXT NOT NULL,
  subject TEXT NOT NULL, body TEXT NOT NULL,
  state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL,
  next_attempt_at BIGINT NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
  transport TEXT, provider_ref TEXT, accepted_at BIGINT, last_error TEXT
);
CREATE UNIQUE INDEX ux_jobs_dedupe ON notification_jobs (dedupe_key);
CREATE INDEX ix_jobs_state ON notification_jobs (state, next_attempt_at);
CREATE INDEX ix_jobs_incident ON notification_jobs (incident_id);
CREATE TABLE delivery_attempts (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL, attempt INTEGER NOT NULL, at BIGINT NOT NULL,
  transport TEXT NOT NULL, outcome TEXT NOT NULL, detail TEXT, duration_ms INTEGER
);
CREATE INDEX ix_attempts_job ON delivery_attempts (job_id);
CREATE TABLE suppressions (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, selector TEXT NOT NULL,
  starts_at BIGINT NOT NULL, ends_at BIGINT NOT NULL, actor TEXT NOT NULL, reason TEXT NOT NULL,
  created_at BIGINT NOT NULL, cancelled_at BIGINT, cancelled_by TEXT
);
CREATE INDEX ix_suppressions_end ON suppressions (ends_at);
CREATE TABLE audit_events (
  id TEXT PRIMARY KEY, at BIGINT NOT NULL, actor TEXT NOT NULL, actor_role TEXT,
  action TEXT NOT NULL, target TEXT, detail TEXT, correlation_id TEXT
);
CREATE INDEX ix_audit_time ON audit_events (at);
CREATE TABLE monitoring_faults (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, check_id TEXT, opened_at BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL, resolved_at BIGINT, detail TEXT
);
CREATE INDEX ix_faults_open ON monitoring_faults (resolved_at, kind);
CREATE TABLE captured_mail (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL, at BIGINT NOT NULL,
  recipients TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL
);
CREATE TABLE leases (name TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at BIGINT NOT NULL);
CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at BIGINT NOT NULL);
`,
  },
  {
    id: '002_managed_config',
    sql: `
CREATE TABLE config_entities (
  kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, version INTEGER NOT NULL,
  created_at BIGINT NOT NULL, created_by TEXT NOT NULL, updated_at BIGINT NOT NULL, updated_by TEXT NOT NULL,
  deleted_at BIGINT, deleted_by TEXT,
  PRIMARY KEY (kind, id)
);
CREATE TABLE config_history (
  id TEXT PRIMARY KEY, at BIGINT NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL, entity_id TEXT NOT NULL,
  action TEXT NOT NULL, version INTEGER NOT NULL, body TEXT, note TEXT, revision_id TEXT
);
CREATE INDEX ix_config_history ON config_history (kind, entity_id, at);
CREATE INDEX ix_config_history_time ON config_history (at);
ALTER TABLE incidents ADD COLUMN scope TEXT;
ALTER TABLE incidents ADD COLUMN owner TEXT;
ALTER TABLE incidents ADD COLUMN resolved_by TEXT;
ALTER TABLE incidents ADD COLUMN resolution TEXT;
ALTER TABLE incidents ADD COLUMN root_cause TEXT;
ALTER TABLE incidents ADD COLUMN fixed_by TEXT;
ALTER TABLE incidents ADD COLUMN review_by TEXT;
ALTER TABLE incidents ADD COLUMN review_at BIGINT;
UPDATE incidents SET resolved_by = 'pulse' WHERE state = 'resolved' AND resolved_by IS NULL;
CREATE INDEX ix_results_check_time ON check_results (check_id, kind, scheduled_at);
CREATE INDEX ix_jobs_created ON notification_jobs (created_at);
`,
  },
  {
    id: '003_diagnostics',
    sql: `
ALTER TABLE check_results ADD COLUMN diagnostics TEXT;
CREATE INDEX ix_results_outcome ON check_results (check_id, outcome, scheduled_at);
`,
  },
  {
    id: '004_access_and_settings',
    sql: `
CREATE TABLE users (
  id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, email TEXT, name TEXT, source TEXT NOT NULL,
  role TEXT, role_override TEXT, group_count INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL, created_by TEXT, last_login_at BIGINT, last_seen_at BIGINT,
  login_count INTEGER NOT NULL DEFAULT 0, note TEXT
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL,
  created_at BIGINT NOT NULL, last_seen_at BIGINT NOT NULL, expires_at BIGINT NOT NULL,
  ended_at BIGINT, end_reason TEXT, ip TEXT, user_agent TEXT, via TEXT NOT NULL
);
CREATE INDEX ix_sessions_user ON sessions (user_id, ended_at);
CREATE TABLE app_settings (
  k TEXT PRIMARY KEY, v TEXT NOT NULL, version INTEGER NOT NULL,
  updated_at BIGINT NOT NULL, updated_by TEXT NOT NULL
);
`,
  },
  {
    id: '005_user_activity',
    sql: `
CREATE TABLE user_activity (
  id TEXT PRIMARY KEY, at BIGINT NOT NULL, ended_at BIGINT,
  username TEXT NOT NULL, role TEXT, session_id TEXT,
  page TEXT NOT NULL, target_kind TEXT, target TEXT
);
CREATE INDEX ix_activity_time ON user_activity (at);
CREATE INDEX ix_activity_user ON user_activity (username, at);
CREATE INDEX ix_activity_open ON user_activity (session_id, ended_at);
CREATE INDEX ix_events_type ON incident_events (type, at);
`,
  },
];

/**
 * Refuses to start in a schema that already holds another application's tables: creating or
 * altering tables there could damage that application's data. An empty schema, or one that Pulse
 * created, is fine.
 */
export async function assertOwnSchema(db: Db): Promise<void> {
  const where = await db.get<{ s: string }>('SELECT current_schema() AS s');
  const schema = where?.s ?? '(none)';
  const tables = (await db.all<{ t: string }>('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema()')).map((r) => r.t);
  if (!tables.filter((t) => t !== 'schema_migrations').length) return;
  const ours = new Set(MIGRATIONS.map((m) => m.id));
  const applied = tables.includes('schema_migrations')
    ? (await db.all<{ id: string }>('SELECT id FROM schema_migrations').catch(() => [] as { id: string }[])).map((r) => r.id)
    : [];
  if (applied.some((id) => ours.has(id))) return;
  throw new Error(
    `refusing to start: schema "${schema}" already holds ${tables.length} table(s) from another application ` +
      `(for example ${tables.slice(0, 3).join(', ')}). Give Orion Pulse its own schema with POSTGRES_SCHEMA, for example orion_pulse.`,
  );
}

export async function migrate(db: Db, now = Date.now()): Promise<string[]> {
  await assertOwnSchema(db);
  await db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)');
  return db.tx(async (t) => {
    // Serialize concurrent migrators (overlapping deployments).
    await t.all('SELECT pg_advisory_xact_lock(4242001)');
    const done = new Set((await t.all<{ id: string }>('SELECT id FROM schema_migrations')).map((r) => r.id));
    const applied: string[] = [];
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      for (const stmt of m.sql.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean)) await t.exec(stmt);
      await t.run('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)', [m.id, now]);
      applied.push(m.id);
    }
    return applied;
  });
}
