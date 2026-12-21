#!/usr/bin/env node
/**
 * Packs the application source into one text file that restore-app.mjs turns back into the
 * original folder structure.
 *
 *   node scripts/pack-app.mjs [output.txt]
 *
 * Included: every file git tracks plus new files that are not ignored. Anything excluded by
 * .gitignore (node_modules, dist, data, .env) or by .dockerignore's exclusions (hidden files,
 * node_modules, *.map) is left out, except .gitignore, .dockerignore and .env.example. Text files are stored as-is; binary files such
 * as spreadsheets are stored as base64. Each file carries its size and SHA-256 so the restore can
 * prove every byte came back unchanged.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(process.argv[2] ?? join(root, 'bundle', 'orion-pulse-app-code.txt'));
// .gitignore is applied by git below. These mirror the exclusions in .dockerignore
// (hidden files and folders, node_modules, source maps) plus logs and the bundle output itself.
const SKIP = [/^bundle\//, /\.log$/, /(^|\/)\.[^/]*/, /(^|\/)node_modules\//, /\.map$/];
// Project dot-files needed to rebuild, run and containerize the app are kept.
const KEEP = new Set(['.gitignore', '.dockerignore', '.env.example']);

const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' });
const files = [...new Set(listed.split('\0').filter(Boolean))]
  .map((f) => f.replaceAll('\\', '/'))
  .filter((f) => KEEP.has(f) || !SKIP.some((re) => re.test(f)))
  .sort();

const decoder = new TextDecoder('utf-8', { fatal: true });
/**
 * text: UTF-8 with LF line endings. crlf: UTF-8 with only CRLF line endings, stored with LF and
 * turned back into CRLF on restore. base64: anything else (binary, or mixed line endings), so the
 * exact bytes survive any line-ending conversion of the bundle in transit.
 */
function encodingOf(buf) {
  if (buf.includes(0)) return 'base64';
  let s;
  try {
    s = decoder.decode(buf);
  } catch {
    return 'base64';
  }
  if (!s.includes('\r')) return 'text';
  return s.replace(/\r\n/g, '').includes('\r') || /(^|[^\r])\n/.test(s) ? 'base64' : 'crlf';
}

const boundary = randomBytes(12).toString('hex');
const parts = [
  'ORION-PULSE-BUNDLE v1',
  `boundary: ${boundary}`,
  `created: ${new Date().toISOString()}`,
  `files: ${files.length}`,
  'Restore with: node restore-app.mjs <this file> <target folder>',
  '',
];
let text = 0;
let binary = 0;
for (const path of files) {
  let buf;
  try {
    buf = readFileSync(join(root, path));
  } catch {
    continue; // deleted from disk but still in the git index
  }
  const sha = createHash('sha256').update(buf).digest('hex');
  const enc = encodingOf(buf);
  const body = enc === 'base64' ? buf.toString('base64').replace(/.{1,76}/g, '$&\n').trimEnd() : buf.toString('utf8').replace(/\r\n/g, '\n');
  if (enc !== 'base64' && body.includes(boundary)) throw new Error(`boundary collision in ${path}; run again`);
  enc === 'base64' ? binary++ : text++;
  parts.push(`=====${boundary} FILE ${enc} ${buf.length} ${sha} ${path}`, body, `=====${boundary} END`);
}
parts.push(`=====${boundary} EOF`, '');

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, parts.join('\n'), 'utf8');
console.log(`Packed ${text + binary} files (${text} text, ${binary} binary) into ${out}`);
