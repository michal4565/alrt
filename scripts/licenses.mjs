// Licence report for every installed package listed in package-lock.json.
// Exits non-zero if any package has a licence outside the allow list.
// Usage: npm run licenses            (all packages)
//        npm run licenses -- --prod  (runtime dependencies only)
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ALLOWED = new Set(['MIT', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD', 'BlueOak-1.0.0', 'CC0-1.0', 'Unlicense', 'Python-2.0', 'CC-BY-4.0', 'MPL-2.0', 'MIT-0', 'OFL-1.1']);
const prodOnly = process.argv.includes('--prod');
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));

const counts = new Map();
const problems = [];
let total = 0;
for (const [path, meta] of Object.entries(lock.packages ?? {})) {
  if (!path.startsWith('node_modules/')) continue;
  if (prodOnly && meta.dev) continue;
  const pj = join(path, 'package.json');
  if (!existsSync(pj)) continue; // optional dependency for another platform
  const pkg = JSON.parse(readFileSync(pj, 'utf8'));
  let lic = pkg.license ?? (Array.isArray(pkg.licenses) ? pkg.licenses.map((l) => l.type ?? l).join(' OR ') : undefined) ?? 'UNKNOWN';
  if (typeof lic === 'object') lic = lic.type ?? 'UNKNOWN';
  total++;
  counts.set(lic, (counts.get(lic) ?? 0) + 1);
  const parts = String(lic).replace(/[()]/g, '').split(/\s+(?:OR|AND)\s+/);
  const ok = /\sOR\s/.test(lic) ? parts.some((p) => ALLOWED.has(p)) : parts.every((p) => ALLOWED.has(p));
  if (!ok) problems.push(`${pkg.name}@${pkg.version}: ${lic}`);
}

console.log(`${total} installed packages${prodOnly ? ' (runtime only)' : ''}`);
for (const [lic, n] of [...counts].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${lic}`);
if (problems.length) {
  console.log('\nNot on the allow list (review before release):');
  for (const p of problems) console.log(`  ${p}`);
  process.exit(1);
}
console.log('\nAll licences are on the allow list.');
