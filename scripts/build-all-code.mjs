import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['ALL_APP_CODE.txt', 'recreate-app.sh']);
const SKIP_DIRS = ['data/', 'dist/', 'logs/'];
const STATE = path.join(root, '.handoff-state.json');
const STATE_PREV = path.join(root, '.handoff-state.prev.json');
const args = new Set(process.argv.slice(2));
const full = args.has('--full');
const again = args.has('--again');
const check = args.has('--check');
const withPictures = true; // spreadsheets and pictures always travel (base64 at the end of the file)
const uncommitted = args.has('--uncommitted');

let listed;
try {
  listed = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: root, encoding: 'utf8' }).split('\n').map((s) => s.trim()).filter(Boolean);
} catch {
  console.error('This script needs git (it uses .gitignore to decide what belongs to the source).');
  process.exit(1);
}

const files = new Map();
const binfiles = new Map();
const BINARY_OK = /\.(xlsx|png|jpe?g|pdf)$/i;
const skippedBinary = [];
for (const rel of [...new Set(listed)].sort()) {
  const abs = path.join(root, rel);
  if (SKIP.has(rel) || SKIP_DIRS.some((d) => rel.startsWith(d)) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
  const buf = fs.readFileSync(abs);
  if (buf.includes(0)) {
    if (withPictures && BINARY_OK.test(rel)) binfiles.set(rel, { buf, hash: crypto.createHash('sha256').update(buf).digest('hex') });
    else skippedBinary.push(rel);
    continue;
  }
  let text = buf.toString('utf8').replace(/\r\n/g, '\n');
  if (text && !text.endsWith('\n')) text += '\n';
  files.set(rel, { text, hash: crypto.createHash('sha256').update(text).digest('hex') });
}

const readState = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')).files || null; } catch { return null; } };
const current = readState(STATE);
const base = full ? {} : (again ? readState(STATE_PREV) : null) || current || {};
const first = !full && !current;

// --uncommitted: every file that differs from the last commit, however often the file has been built
const gitList = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').map((s) => s.trim()).filter(Boolean);
const fresh = uncommitted ? new Set([...gitList('ls-files', '-o', '--exclude-standard'), ...gitList('diff', '--name-only', '--diff-filter=A', 'HEAD')]) : null;
const edited = uncommitted ? new Set([...fresh, ...gitList('diff', '--name-only', 'HEAD')]) : null;
const differs = ([rel, f]) => (uncommitted ? edited.has(rel) : base[rel] !== f.hash);

const changedText = [...files].filter(differs).map(([rel]) => rel);
const changedBin = [...binfiles].filter(differs).map(([rel]) => rel);
const changed = [...changedText, ...changedBin];
const removed = full ? [] : uncommitted ? gitList('diff', '--name-only', '--no-renames', '--diff-filter=D', 'HEAD').filter((rel) => !SKIP.has(rel)) : Object.keys(base).filter((rel) => !files.has(rel) && !binfiles.has(rel) && !(BINARY_OK.test(rel) && !withPictures));
const kind = (rel) => ((uncommitted ? fresh.has(rel) : base[rel] === undefined) ? 'new' : 'changed');

if (check) {
  console.log(`${full ? 'Whole application' : uncommitted ? 'Not committed yet' : 'Since the last hand-over'}: ${changed.length} file(s)${removed.length ? `, ${removed.length} to delete` : ''}\n`);
  for (const rel of changed) console.log(`  ${full ? '' : kind(rel).padEnd(8)}/${rel}`);
  for (const rel of removed) console.log(`  delete  /${rel}`);
  process.exit(0);
}
if (first) console.log('No earlier hand-over is recorded on this PC: writing the whole application.');

const parts = changedText.map((rel) => `/${rel}\n${files.get(rel).text}\n`);
if (removed.length) parts.push(`/_REMOVED.txt\n${removed.map((r) => `/${r}`).join('\n')}\n\n`);
if (changedBin.length) {
  parts.push('@@BINARY-SECTION\n');
  for (const rel of changedBin) parts.push(`@@FILE /${rel}\n${(binfiles.get(rel).buf.toString('base64').match(/.{1,76}/g) || []).join('\n')}\n`);
  parts.push('@@END\n');
}
fs.writeFileSync(path.join(root, 'ALL_APP_CODE.txt'), parts.join(''), 'utf8');

if (current && !again) fs.writeFileSync(STATE_PREV, JSON.stringify({ at: new Date().toISOString(), files: current }, null, 1));
fs.writeFileSync(STATE, JSON.stringify({ note: 'what the other laptop has after the last hand-over', at: new Date().toISOString(), files: Object.fromEntries([...files, ...binfiles].map(([rel, f]) => [rel, f.hash])) }, null, 1));

const bytes = fs.statSync(path.join(root, 'ALL_APP_CODE.txt')).size;
console.log(`ALL_APP_CODE.txt written: ${changed.length} file(s), ${(bytes / 1024).toFixed(0)} KB${full ? ' (the whole application)' : ' (only what changed)'}${removed.length ? `; ${removed.length} file(s) to delete` : ''}`);
if (!full) for (const rel of changed) console.log(`  ${kind(rel).padEnd(8)}/${rel}`);
for (const rel of removed) console.log(`  delete  /${rel}`);
if (!changed.length && !removed.length) console.log('Nothing changed since the last hand-over: there is nothing to carry over.');
if (changedBin.length) console.log(`  (${changedBin.length} picture / document file(s) are written as base64 text at the end; recreate-app.sh turns them back into files)`);
if (skippedBinary.length && full) console.log(`Skipped binary files: ${skippedBinary.join(', ')}`);
