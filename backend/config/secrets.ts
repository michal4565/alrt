import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerSecret } from '../util/sanitize.js';

/**
 * Secret resolution, server side only. For a secret named NAME the order is:
 *   1. environment variable NAME (Secret-backed env in OpenShift, .env locally)
 *   2. file named by NAME_FILE
 *   3. file NAME inside the secrets directory (mounted Secret volume)
 * Files are re-read on every use so a rotated mounted Secret takes effect without a restart.
 * Resolved values are registered with the sanitizer so they are masked if they ever leak into text.
 */
export function resolveSecret(name: string, env: NodeJS.ProcessEnv = process.env, secretsDir?: string): string | undefined {
  let value = env[name];
  if (!value) {
    const file = env[`${name}_FILE`] ?? (secretsDir ? join(secretsDir, name) : undefined);
    if (file && existsSync(file)) {
      try {
        value = readFileSync(file, 'utf8').trim();
      } catch {
        value = undefined;
      }
    }
  }
  if (value) registerSecret(value);
  return value || undefined;
}

export function secretPresent(name: string, env: NodeJS.ProcessEnv, secretsDir?: string): boolean {
  return Boolean(env[name] || (env[`${name}_FILE`] && existsSync(env[`${name}_FILE`]!)) || (secretsDir && existsSync(join(secretsDir, name))));
}
