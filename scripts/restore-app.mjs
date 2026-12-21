#!/usr/bin/env node
/**
 * Rebuilds the application folder from a bundle made by pack-app.mjs.
 * Needs only Node.js (18 or later); no packages.
 *
 *   node restore-app.mjs <bundle.txt> [target folder] [--force]
 *
 * The target folder defaults to ./orion-pulse. Existing files are never overwritten unless
 * --force is given. Every file is checked against its recorded size and SHA-256; any mismatch
 * stops the restore before anything is written.
 * Afterwards: cd <target folder>, then npm ci, then npm start.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

const args = process.argv.slice(2);
const force = args.includes('--force');
const [input, target = 'orion-pulse'] = args.filter((a) => a !== '--force');
if (!input) {
  console.error('Usage: node restore-app.mjs <bundle.txt> [target folder] [--force]');
  process.exit(2);
}

const fail = (msg) => {
  console.error(`Restore stopped: ${msg}`);
  process.exit(1);
};

// Accept files whose line endings were changed to CRLF in transit (the checksum still decides).
let data = readFileSync(input, 'utf8').replace(/^\uFEFF/, '');
const crlf = data.includes('\r\n=====');
const header = /^ORION-PULSE-BUNDLE v1\r?\nboundary: ([0-9a-f]+)\r?\n/.exec(data);
if (!header) fail('this is not an Orion Pulse bundle (header missing).');
const boundary = header[1];
const expected = Number(/\nfiles: (\d+)/.exec(data)?.[1] ?? NaN);
const nl = crlf ? '\r\n' : '\n';
const fileTag = `=====${boundary} FILE `;
const endTag = `${nl}=====${boundary} END`;

const root = resolve(target);
const entries = [];
let pos = data.indexOf(fileTag);
while (pos !== -1) {
  const lineEnd = data.indexOf('\n', pos);
  const head = data.slice(pos + fileTag.length, lineEnd).replace(/\r$/, '');
  const m = /^(text|crlf|base64) (\d+) ([0-9a-f]{64}) (.+)$/.exec(head);
  if (!m) fail(`unreadable file header: ${head}`);
  const [, enc, size, sha, path] = m;
  const end = data.indexOf(endTag, lineEnd);
  if (end === -1) fail(`${path} is cut off; the bundle is incomplete.`);
  const body = data.slice(lineEnd + 1, end);

  // Never write outside the target folder.
  const dest = resolve(root, path);
  if (isAbsolute(path) || path.split(/[\\/]/).includes('..') || relative(root, dest).startsWith('..') || !(dest + sep).startsWith(root + sep))
    fail(`unsafe path in bundle: ${path}`);

  // Text bodies are compared with LF endings, whatever the bundle went through in transit.
  const lf = body.replace(/\r\n/g, '\n');
  const buf =
    enc === 'base64' ? Buffer.from(body.replace(/\s+/g, ''), 'base64') : Buffer.from(enc === 'crlf' ? lf.replace(/\n/g, '\r\n') : lf, 'utf8');
  const digest = createHash('sha256').update(buf).digest('hex');
  if (digest !== sha || buf.length !== Number(size)) fail(`${path} does not match its checksum; the bundle was changed or damaged.`);
  entries.push({ path, dest, buf });
  pos = data.indexOf(fileTag, end + endTag.length);
}

if (!data.includes(`=====${boundary} EOF`)) fail('end marker missing; the bundle is incomplete.');
if (entries.length !== expected) fail(`expected ${expected} files but found ${entries.length}.`);
const clashes = entries.filter((e) => existsSync(e.dest));
if (clashes.length && !force) fail(`${clashes.length} file(s) already exist in ${root} (first: ${clashes[0].path}). Use an empty folder or add --force.`);

for (const e of entries) {
  mkdirSync(dirname(e.dest), { recursive: true });
  writeFileSync(e.dest, e.buf);
}
console.log(`Restored ${entries.length} files into ${root}. All checksums match.`);
console.log(`Next: cd "${target}", then npm ci, then npm start (http://127.0.0.1:3626).`);
