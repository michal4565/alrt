import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { readFileSync } from 'node:fs';
import { applyOverlay, resolveCatalog, validateCatalog, type Mode, type RuntimeCatalog } from '../backend/config/catalog.js';
import { loadSettings, type Settings } from '../backend/config/settings.js';
import { PGlite } from '@electric-sql/pglite';
import { pgSingle, type Db } from '../backend/db/db.js';
import { migrate } from '../backend/db/migrations.js';
import { MockServer, mockEnv } from '../backend/mock/mockServer.js';
import type { MailMessage, SendResult, Transport } from '../backend/notify/transports.js';
import type { DirectoryClient } from '../backend/auth/ldap.js';
import { createPulse, type Pulse } from '../backend/pulse.js';
import { FakeClock } from '../backend/util/clock.js';
import { createLogger } from '../backend/util/log.js';

export const T = (hhmmss: string) => Date.parse(`2026-12-20T${hhmmss}Z`);

export class FakeTransport implements Transport {
  sent: MailMessage[] = [];
  fail = false;
  constructor(
    readonly name = 'fake-smtp',
    readonly dependsOnChecks: string[] = [],
  ) {}
  async send(msg: MailMessage): Promise<SendResult> {
    if (this.fail) return { accepted: false, detail: 'relay unavailable (ECONNREFUSED)' };
    this.sent.push(msg);
    return { accepted: true, providerRef: `fake-${this.sent.length}`, detail: 'accepted' };
  }
}

export function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'orion-pulse-test-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Builds a runtime catalog from a YAML/object definition. */
export function catalogFrom(def: Record<string, unknown>, env: NodeJS.ProcessEnv, mode: Mode = 'local'): RuntimeCatalog {
  const v = validateCatalog(def);
  if (!v.catalog) throw new Error(JSON.stringify(v.issues, null, 2));
  const rc = resolveCatalog(v.catalog, env, mode);
  rc.issues.unshift(...v.issues);
  return rc;
}

export function sampleCatalogDef(overlay?: Record<string, unknown>): Record<string, unknown> {
  const base = YAML.parse(readFileSync('backend/mock/catalog.yaml', 'utf8'));
  const issues: never[] = [];
  let merged = base;
  if (overlay) merged = applyOverlay(merged, overlay, issues);
  return merged;
}

/** One critical GraphQL check at a 30s cadence aligned to :00/:30 (the acceptance-test fixture). */
export function referenceCatalogDef(extraChecks: Record<string, unknown>[] = [], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = YAML.parse(readFileSync('backend/mock/catalog.yaml', 'utf8'));
  const ref = base.checks.find((c: { id: string }) => c.id === 'reference-lookup');
  return {
    ...base,
    environment: 'prod',
    policies: undefined,
    network: { allowedHosts: ['127.0.0.1'] },
    checks: [{ ...ref, schedule: { offset: '0s' } }, ...extraChecks],
    ...overrides,
  };
}

let template: PGlite | undefined;

/** A fresh, migrated embedded PostgreSQL database (cloned from a template, ~0.1s). */
export async function freshDb(): Promise<Db> {
  if (!template) {
    template = new PGlite();
    await migrate(pgSingle(template as never), 0);
  }
  return pgSingle((await template.clone()) as never);
}

export interface Harness {
  pulse: Pulse;
  clock: FakeClock;
  db: Db;
  mock: MockServer;
  env: NodeJS.ProcessEnv;
  mail: FakeTransport;
  logs: string[];
  settings: Settings;
  restart(): Promise<void>;
  close(): Promise<void>;
  tickAt(t: number): Promise<void>;
  jobs(): Promise<{ event: string; state: string; target_groups: string; subject: string; body: string; incident_id: string }[]>;
}

export async function harness(opts: {
  catalog: (env: NodeJS.ProcessEnv) => Record<string, unknown>;
  start: number;
  settings?: Record<string, string>;
  transports?: (mail: FakeTransport) => Transport[];
  env?: Record<string, string>;
  mock?: MockServer;
  directoryClient?: () => DirectoryClient;
}): Promise<Harness> {
  const mock = opts.mock ?? new MockServer();
  if (!mock.port) await mock.start(0);
  mock.state.timeoutMs = 1500;
  mock.state.slowMs = 120;
  const tmp = tempDir();
  const env: NodeJS.ProcessEnv = {
    ...mockEnv(mock.port),
    NOTIFY_PORTAL_ONCALL: 'portal-oncall@example.invalid',
    NOTIFY_PORTAL_ESCALATION: 'duty-manager@example.invalid',
    NOTIFY_WORKSPACE_ONCALL: 'workspace-oncall@example.invalid',
    NOTIFY_PLATFORM_DIGEST: 'platform-digest@example.invalid',
    OWNER_REFERENCE_TEAM: 'reference-team@example.invalid',
    ...opts.env,
  };
  const settings = loadSettings({ PULSE_MODE: 'local', PULSE_MAIL_CAPTURE_DIR: join(tmp.dir, 'mail'), PULSE_PUBLIC_URL: 'https://pulse.example.invalid', ...opts.settings });
  const clock = new FakeClock(opts.start);
  const mail = new FakeTransport();
  const logs: string[] = [];
  const log = createLogger({ level: 'debug', sink: (l) => logs.push(l) });
  const db = await freshDb();
  const build = async (d: Db) => createPulse({ settings, env, db: d, clock, seed: () => opts.catalog(env), log, transports: opts.transports ? opts.transports(mail) : [mail], mock, instanceId: 'test-a', directoryClient: opts.directoryClient });
  let pulse = await build(db);
  const h: Harness = {
    pulse,
    clock,
    db,
    mock,
    env,
    mail,
    logs,
    settings,
    /** Process restart: a new Pulse instance against the same PostgreSQL database. */
    async restart() {
      await h.pulse.stop();
      pulse = await build(db);
      h.pulse = pulse;
    },
    async close() {
      await h.pulse.stop();
      await h.db.close();
      if (!opts.mock) await mock.stop();
      tmp.cleanup();
    },
    async tickAt(t: number) {
      clock.set(t);
      await h.pulse.scheduler.tick();
    },
    async jobs() {
      return h.db.all('SELECT * FROM notification_jobs ORDER BY created_at, event');
    },
  };
  return h;
}

/** Serves an Express app on an ephemeral loopback port. */
export async function serve(app: http.RequestListener) {
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, json };
  };
  return { base, call, close: () => new Promise<void>((r) => server.close(() => r())) };
}
