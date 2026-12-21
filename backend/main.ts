import { applicationEnv } from './config/environment.js';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { resolve } from 'node:path';
import { CatalogError } from './config/catalog.js';
import { initialCatalog } from './config/bootstrap.js';
import { resolveSecret } from './config/secrets.js';
import { buildEnv, loadSettings, SettingsError } from './config/settings.js';
import { openEmbeddedPostgres, openPostgres } from './db/db.js';
import { createOpsApp } from './routes/app.js';
import { MockServer } from './mock/mockServer.js';
import { createPulse } from './pulse.js';
import { systemClock } from './util/clock.js';
import { createLogger, logOptions } from './util/log.js';

async function main(): Promise<void> {
  const bootstrapMode = process.env.PULSE_MODE ?? (process.env.NODE_ENV === 'production' ? 'production' : 'local');
  // Local mode layers the committed loopback demo values under .env and the real environment.
  const env = applicationEnv(buildEnv(process.env, bootstrapMode === 'local' ? ['backend/mock/local.env', '.env'] : []));
  const settings = loadSettings(env);
  const log = createLogger({ level: settings.logLevel, ...logOptions(env) });

  if (settings.auth.mode === 'local') log.warn('LDAP disabled for loopback testing', { role: settings.auth.localRole });

  // The seed file is only read when the database holds no configuration yet (first start).
  const seed = () => initialCatalog(settings);

  const ca = settings.caFile ? [readFileSync(settings.caFile, 'utf8')] : undefined;
  const db = settings.dbUrl
    ? await openPostgres(settings.dbUrl, {
        password: resolveSecret('PULSE_DB_PASSWORD', env, settings.secretsDir),
        database: settings.database,
        ca: ca?.join('\n'),
        onTls: (tls) => {
          if (tls.verified === false)
            log.warn('PostgreSQL: TLS is on but the server certificate is NOT checked', {
              reason: tls.reason,
              fix: 'set POSTGRES_SSL_CA_FILE to the CA that signed the database certificate',
            });
        },
      })
    : await openEmbeddedPostgres(settings.embeddedDbDir);

  let mock: MockServer | undefined;
  if (settings.mode === 'local') {
    mock = new MockServer();
    await mock.start(settings.mockPort);
    log.success('loopback mock API started', { url: `http://127.0.0.1:${mock.port}` });
  }

  const pulse = await createPulse({ settings, env, db, clock: systemClock, seed, log, mock, ca, uiDir: resolve('dist/ui') });
  const catalog = pulse.catalog;
  const server = http.createServer(pulse.app);
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  await new Promise<void>((r) => server.listen(settings.port, settings.host, () => r()));
  let ops: http.Server | undefined;
  if (settings.opsPort) {
    ops = http.createServer(createOpsApp({ db, metrics: pulse.metrics, catalog: () => pulse.catalog, settings, env, clock: systemClock }));
    await new Promise<void>((r) => ops!.listen(settings.opsPort!, '0.0.0.0', () => r()));
  }
  pulse.scheduler.start(1000);
  log.success('orion pulse started', {
    mode: settings.mode,
    environment: catalog.environment,
    revision: catalog.revisionId,
    url: settings.publicUrl || `port ${settings.port} (PULSE_PUBLIC_URL not set: alert emails carry no dashboard link)`,
    database: db.engine === 'embedded' ? `embedded PostgreSQL (${settings.embeddedDbDir})` : 'PostgreSQL server',
    checks: catalog.checks.filter((c) => c.enabled).length,
    instance: pulse.instanceId,
  });


  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info('shutting down', { signal });
    await pulse.stop();
    server.close();
    ops?.close();
    await mock?.stop();
    await db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch(function startupFailure(e) {
  const log = createLogger({ ...logOptions(process.env), sink: line => process.stderr.write(line + '\n') });
  const known = e instanceof SettingsError || e instanceof CatalogError;
  log.error(known ? e.message : 'Startup failed', { code: e?.code ?? e?.name ?? 'UNKNOWN' });
  process.exit(1);
});
