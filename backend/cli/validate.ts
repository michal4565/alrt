/**
 * Catalog validation. Sends no network requests.
 *   npm run validate -- --catalog my-catalog.yaml --env-file my.env --mode production
 * Exit code 0 = valid, 1 = errors (or warnings with --strict).
 */
import { CatalogError, estimateDailyRecords, loadRuntimeCatalog, type Mode } from '../config/catalog.js';
import { buildEnv } from '../config/settings.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const catalog = arg('catalog') ?? 'backend/mock/catalog.yaml';
const overlay = arg('overlay');
const demo = !arg('catalog') && !overlay;
const envFile = arg('env-file') ?? (demo ? 'backend/mock/local.env' : undefined);
const strict = process.argv.includes('--strict');
const mode = (arg('mode') ?? (demo || overlay?.includes('local') ? 'local' : 'production')) as Mode;
const env = buildEnv(process.env, envFile ? [envFile] : []);

try {
  const rc = loadRuntimeCatalog(catalog, overlay, env, mode, { secretsDir: env.PULSE_SECRETS_DIR });
  const warnings = rc.issues.filter((i) => i.severity === 'warning');
  for (const w of warnings) console.log(`WARN  ${w.path}: ${w.message}`);
  const est = estimateDailyRecords(rc);
  console.log(`\ncatalog OK  environment=${rc.environment} mode=${mode} revision=${rc.revisionId}`);
  console.log(`checks: ${rc.checks.length} total, ${rc.checks.filter((c) => c.enabled).length} enabled, ${rc.checks.filter((c) => c.configError).length} not runnable`);
  console.log(`estimated volume: ${est.resultsPerDay} detailed results/day from ${est.checks} runnable checks (~${Math.round((est.resultsPerDay * 30) / 1000)}k rows at 30-day retention)`);
  for (const c of rc.checks) {
    const state = !c.enabled ? `disabled (${c.disabledReason})` : c.configError ? `NOT RUNNABLE: ${c.configError}` : `every ${c.policy.intervalMs / 1000}s -> ${c.displayUrl}`;
    console.log(`  ${c.id.padEnd(34)} ${c.importance.padEnd(10)} ${state}`);
  }
  process.exit(strict && warnings.length ? 1 : 0);
} catch (e) {
  if (e instanceof CatalogError) {
    console.error('catalog INVALID');
    for (const i of e.issues) console.error(`${i.severity === 'error' ? 'ERROR' : 'WARN '} ${i.path}: ${i.message}`);
    process.exit(1);
  }
  throw e;
}
