/** Accept the standard platform names for the database, port and logging.
 * Explicit Pulse settings take precedence. Never log the resolved environment. */
export function applicationEnv(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...input };
  const aliases: Record<string, string> = {
    PULSE_DB_URL: 'DATABASE_URL',
    PULSE_DB_PASSWORD: 'POSTGRES_PASSWORD',
    PULSE_LOG_LEVEL: 'LOG_LEVEL',
    PULSE_PORT: 'PORT',
    PULSE_MAIL_DRY_RUN: 'MAIL_DRY_RUN',
  };
  for (const [key, alias] of Object.entries(aliases)) {
    if (env[key] !== undefined || env[key + '_FILE']) continue;
    if (env[alias] !== undefined) env[key] = env[alias];
    if (env[alias + '_FILE']) env[key + '_FILE'] = env[alias + '_FILE'];
  }
  if (!env.PULSE_AUTH_MODE && (env.PULSE_LDAP_URL || env.PULSE_LDAP_MOCK_USERS)) {
    env.PULSE_AUTH_MODE = 'ldap';
  }
  return env;
}
