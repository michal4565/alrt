import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { pgSingle, type Db } from '../backend/db/db.js';
import { migrate } from '../backend/db/migrations.js';
import { DatabaseSync, describeTarget, withoutSync } from '../backend/db/sync.js';
import { runReport, toCsv } from '../backend/controllers/records.js';
import { loadSettings } from '../backend/config/settings.js';
import { createLogger } from '../backend/util/log.js';
import { harness, referenceCatalogDef, T, type Harness } from './helpers.js';

const DAY = 86_400_000;

async function store(): Promise<Db> {
  const pg = new PGlite();
  await pg.waitReady;
  const db = pgSingle(pg as never);
  await migrate(db, 0);
  return db;
}

/** A server stand-in: an embedded database that can be switched off like a network outage. */
function fakeServer(db: Db) {
  const s = { up: true, opened: 0 };
  const connect = async (): Promise<Db> => {
    if (!s.up) throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:1524'), { code: 'ECONNREFUSED' });
    s.opened++;
    // Same database every time; "closing" the connection must not close it.
    return { dialect: 'postgres', engine: 'server', all: db.all.bind(db), get: db.get.bind(db), run: db.run.bind(db), exec: db.exec.bind(db), tx: db.tx.bind(db), ping: db.ping.bind(db), close: async () => undefined };
  };
  return { s, connect };
}

function makeSync(local: Db, connect: () => Promise<Db>, now: () => number, over: Partial<ConstructorParameters<typeof DatabaseSync>[0]> = {}) {
  const logs: string[] = [];
  const sync = new DatabaseSync({
    local, connect, enabled: true, target: 'db.example:1524/orion (schema orion_pulse)', intervalMs: 300_000, restoreWaitMs: 0, historyDays: 365,
    log: createLogger({ level: 'debug', sink: (l) => logs.push(l) }), now, ...over,
  });
  return { sync, logs };
}

const user = (db: Db, id: string, at: number) =>
  db.run("INSERT INTO users (id, username, name, source, role, created_at, login_count) VALUES (?,?,?,'ldap','viewer',?,1)", [id, id, `Name ${id}`, at]);

describe('local store copied to the database', () => {
  it('copies changes, keeps them while the database is down, and catches up when it is back', async () => {
    const local = await store();
    const serverDb = await store();
    const { s, connect } = fakeServer(serverDb);
    let now = T('09:00:00');
    const { sync, logs } = makeSync(local, connect, () => now);
    await sync.prepare(); // new local store, empty server: nothing to restore
    expect(await local.get("SELECT v FROM kv WHERE k = 'sync_target'")).toMatchObject({ v: 'db.example:1524/orion (schema orion_pulse)' });

    await user(local, 'alice', now);
    await local.run("INSERT INTO sessions (id, token_hash, user_id, created_at, last_seen_at, expires_at, via) VALUES ('s1','secret-hash','alice',?,?,?,'password')", [now, now, now + DAY]);
    await sync.run();
    expect(await serverDb.get('SELECT username, name FROM users')).toEqual({ username: 'alice', name: 'Name alice' });
    // Sign-in token fingerprints are never copied.
    expect(await serverDb.get("SELECT token_hash FROM sessions WHERE id = 's1'")).toEqual({ token_hash: 'copied:s1' });
    expect((await sync.status()).pending).toBe(0);

    // Database down: changes pile up on this machine; a row changed many times is sent once.
    s.up = false;
    now += 300_000;
    await user(local, 'bob', now);
    for (let i = 0; i < 5; i++) await local.run('UPDATE users SET login_count = login_count + 1 WHERE id = ?', ['bob']);
    await sync.run();
    let st = await sync.status();
    expect(st).toMatchObject({ online: false, pending: 1 });
    expect(st.lastError).toMatch(/ECONNREFUSED/);
    expect(logs.join('\n')).toMatch(/kept on this machine/);
    expect(await serverDb.get("SELECT 1 AS x FROM users WHERE id = 'bob'")).toBeUndefined();

    s.up = true;
    now += 300_000;
    await sync.run();
    st = await sync.status();
    expect(st).toMatchObject({ online: true, pending: 0, lastCopied: 1 });
    expect(await serverDb.get("SELECT login_count FROM users WHERE id = 'bob'")).toEqual({ login_count: 6 });
    expect(logs.join('\n')).toMatch(/reachable again/);

    // Housekeeping only shrinks the local store; a person's removal is copied.
    await withoutSync(local, (t) => t.run("DELETE FROM sessions WHERE id = 's1'"));
    await local.run("DELETE FROM users WHERE id = 'bob'");
    await sync.run();
    expect(await serverDb.get("SELECT id FROM sessions WHERE id = 's1'")).toEqual({ id: 's1' });
    expect(await serverDb.get("SELECT 1 AS x FROM users WHERE id = 'bob'")).toBeUndefined();
    expect(s.opened).toBeGreaterThanOrEqual(3); // a fresh connection for every copy
  });

  it('rebuilds a new local store from the database (server wins), now or at first contact', async () => {
    const serverDb = await store();
    await serverDb.run("INSERT INTO config_entities (kind, id, body, version, created_at, created_by, updated_at, updated_by) VALUES ('owner','team-a','{}',3,1,'x',1,'x')");
    await user(serverDb, 'carol', 1);
    const now = T('10:00:00');
    await serverDb.run("INSERT INTO check_results (id, check_id, kind, scheduled_at, started_at, duration_ms, outcome, reason_code, correlation_id, revision_id) VALUES ('old','m1','scheduled',?,?,5,'ok','ok','c','r'), ('new','m1','scheduled',?,?,5,'ok','ok','c','r')", [now - 40 * DAY, now - 40 * DAY, now - 3600_000, now - 3600_000]);

    const local = await store();
    const { connect } = fakeServer(serverDb);
    await makeSync(local, connect, () => now).sync.prepare();
    expect(await local.get("SELECT version FROM config_entities WHERE id = 'team-a'")).toEqual({ version: 3 });
    expect((await local.all('SELECT id FROM check_results')).map((r) => r.id)).toEqual(['new']); // only recent raw checks come back
    expect((await local.get<{ n: number }>('SELECT COUNT(*)::int AS n FROM sync_outbox'))!.n).toBe(0); // restored rows are not sent back

    // Database unreachable at start: start empty, load from the database at the first successful copy.
    const local2 = await store();
    const f = fakeServer(serverDb);
    f.s.up = false;
    const { sync } = makeSync(local2, f.connect, () => now);
    let reloaded = 0;
    sync.onRestored = async () => void reloaded++;
    await sync.prepare();
    expect((await sync.status()).restorePending).toBe(true);
    await user(local2, 'dave', now); // made while offline: kept and copied
    f.s.up = true;
    await sync.run();
    expect(reloaded).toBe(1);
    expect(await local2.get("SELECT id FROM config_entities WHERE id = 'team-a'")).toBeTruthy();
    expect(await serverDb.get("SELECT id FROM users WHERE id = 'dave'")).toBeTruthy();
    expect((await sync.status()).restorePending).toBe(false);
  });

  it('sends everything the first time an existing store is pointed at a database, and stops when turned off', async () => {
    const local = await store();
    await user(local, 'erin', 1);
    await user(local, 'frank', 1);
    await local.run("INSERT INTO incidents (id, check_id, environment, cluster, service, operation, importance, kind, state, first_failure_at, opened_at, revision_id, updated_at) VALUES ('INC-1','m1','prod','c','S','O','high','down','open',1,1,'r',1)");
    const serverDb = await store();
    const { connect } = fakeServer(serverDb);
    const { sync } = makeSync(local, connect, () => T('11:00:00'));
    await sync.prepare();
    expect((await sync.status()).pending).toBe(3);
    await sync.run();
    expect((await serverDb.all('SELECT id FROM users ORDER BY id')).map((r) => r.id)).toEqual(['erin', 'frank']);

    const off = makeSync(local, connect, () => T('11:00:00'), { enabled: false });
    await off.sync.prepare();
    await user(local, 'gina', 2);
    expect(await local.get("SELECT 1 AS x FROM information_schema.tables WHERE table_name = 'sync_outbox'")).toBeUndefined();
    expect((await off.sync.status()).enabled).toBe(false);
  });

  it('describes the database without the user name and reads PULSE_DATABASE', () => {
    expect(describeTarget('postgres://app_user@db.corp:1524/orion_dev', 'orion_pulse')).toBe('db.corp:1524/orion_dev (schema orion_pulse)');
    const env = { POSTGRES_HOSTNAME: 'db.corp', POSTGRES_DATABASE: 'd', POSTGRES_USER: 'u' };
    expect(loadSettings({ PULSE_MODE: 'local', ...env }).sync.enabled).toBe(true);
    expect(loadSettings({ PULSE_MODE: 'local', ...env, PULSE_DATABASE: 'off' }).sync.enabled).toBe(false);
    expect(loadSettings({ PULSE_MODE: 'local' }).sync.enabled).toBe(false);
    expect(loadSettings({ PULSE_MODE: 'local', PULSE_DATA_DIR: 'C:/pulse' }).embeddedDbDir.replace(/\\/g, '/')).toBe('C:/pulse/pgdata');
    expect(() => loadSettings({ PULSE_MODE: 'local', PULSE_DATABASE: 'on' })).toThrow(/PULSE_DATABASE=on needs/);
    expect(() => loadSettings({ PULSE_MODE: 'local', ...env, PULSE_DB_SYNC_SECONDS: '10' })).toThrow(/between 60 and 3600/);
    expect(() => loadSettings({ PULSE_MODE: 'local', PULSE_DATABASE: 'maybe' })).toThrow(/on or off/);
  });
});

describe('activity and reports', () => {
  let h: Harness;
  afterEach(async () => {
    await h?.close();
    h = undefined as unknown as Harness;
  });

  it('records which page and API each person looks at and for how long', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('09:00:00'), settings: { PULSE_AUTH_MODE: 'ldap', PULSE_LDAP_MOCK_USERS: 'ops:ops-pass-1:operator:Otto Ops' } });
    const server = http.createServer(h.pulse.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let cookie = '';
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(base + path, { method, headers: { 'x-pulse-request': '1', 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const set = res.headers.get('set-cookie');
      if (set) cookie = `pulse_session=${/pulse_session=([^;]*)/.exec(set)?.[1] ?? ''}`;
      const text = await res.text();
      return { status: res.status, text, json: text ? (() => { try { return JSON.parse(text); } catch { return null; } })() : null };
    };
    try {
      await call('POST', '/api/v1/auth/login', { username: 'ops', password: 'ops-pass-1' });
      const monitor = h.pulse.catalog.checks[0].id;
      expect((await call('POST', '/api/v1/activity', { page: 'monitors' })).status).toBe(204);
      h.clock.set(T('09:02:00'));
      await call('POST', '/api/v1/activity', { page: 'monitor', targetKind: 'monitor', target: monitor });
      await call('POST', '/api/v1/activity', { page: 'monitor', targetKind: 'monitor', target: monitor }); // same page: ignored
      h.clock.set(T('09:12:00'));
      await call('POST', '/api/v1/activity', { away: true });
      const rows = await h.db.all<{ page: string; at: number; ended_at: number }>('SELECT page, at, ended_at FROM user_activity ORDER BY at');
      expect(rows.map((r) => [r.page, (r.ended_at - r.at) / 60_000])).toEqual([['monitors', 2], ['monitor', 10]]);

      const people = await call('GET', '/api/v1/records/user-apis?source=local');
      expect(people.status).toBe(403); // editors do not see who looked at what
      const apis = await call('GET', `/api/v1/records/apis?from=${T('08:00:00')}`);
      expect(apis.json).toMatchObject({ kind: 'apis', source: 'local', note: expect.stringMatching(/database is off/) });

      const r = await runReport(h.db, 'user-apis', T('08:00:00'), T('10:00:00'), T('10:00:00'), () => 'Svc – Op');
      expect(r).toEqual([expect.objectContaining({ user: 'ops', api: monitor, minutes: 10, views: 1 })]);
      const u = await runReport(h.db, 'users', T('08:00:00'), T('10:00:00'), T('10:00:00'), () => '');
      expect(u[0]).toMatchObject({ user: 'ops', signIns: 1, minutesActive: 12, pagesViewed: 2, role: 'Editor' });

      // Sign-out closes what was open.
      h.clock.set(T('09:20:00'));
      await call('POST', '/api/v1/activity', { page: 'incidents' });
      h.clock.set(T('09:25:00'));
      await call('POST', '/api/v1/auth/logout', {});
      expect(await h.db.get("SELECT ended_at FROM user_activity WHERE page = 'incidents'")).toEqual({ ended_at: T('09:25:00') });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('builds the API history and incident work log, and exports CSV safely', async () => {
    h = await harness({ catalog: () => referenceCatalogDef(), start: T('09:00:00') });
    const db = h.db;
    await db.run("INSERT INTO check_results (id, check_id, kind, scheduled_at, started_at, duration_ms, outcome, reason_code, correlation_id, revision_id) VALUES ('a','m1','scheduled',?,?,100,'ok','ok','c','r'), ('b','m1','scheduled',?,?,300,'fail','http_status','c','r')", [T('09:00:00'), T('09:00:00'), T('09:01:00'), T('09:01:00')]);
    await db.run("INSERT INTO incidents (id, check_id, environment, cluster, service, operation, importance, kind, state, first_failure_at, opened_at, resolved_at, revision_id, updated_at, root_cause, fixed_by) VALUES ('INC-9','m1','prod','c','Orders','List','high','down','resolved',?,?,?,'r',1,'expired certificate','Priya')", [T('09:01:00'), T('09:01:00'), T('09:31:00')]);
    await db.run("INSERT INTO incident_events (id, incident_id, at, type, actor, detail) VALUES ('e1','INC-9',?,'note','ops','renewing the certificate'), ('e2','INC-9',?,'note','ops','=cmd|evil')", [T('09:05:00'), T('09:10:00')]);
    const apis = await runReport(db, 'apis', T('08:00:00'), T('10:00:00'), T('10:00:00'), () => 'Orders – List');
    expect(apis.find((a) => a.api === 'm1')).toMatchObject({ checks: 2, passed: 1, failed: 1, availabilityPercent: 50, incidents: 1, minutesDown: 30, workNotes: 2 });
    const work = await runReport(db, 'work', T('08:00:00'), T('10:00:00'), T('10:00:00'), () => '');
    expect(work[0]).toMatchObject({ incident: 'INC-9', rootCause: 'expired certificate', fixedBy: 'Priya', noteCount: 2, minutesOpen: 30 });
    expect(work[0].notes).toMatch(/ops: renewing the certificate/);
    expect(toCsv([{ a: '=SUM(A1)', b: 'x,y' }])).toBe("a,b\r\n'=SUM(A1),\"x,y\"\r\n");
  });
});
