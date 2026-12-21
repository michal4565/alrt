/** Accept the directory and notification names already used by the host platform.
 * Explicit Pulse settings take precedence. Never log the resolved environment. */
export function applicationEnv(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...input };
  const aliases: Record<string, string> = {
    PULSE_ROLE_ADMIN_GROUPS: 'VTM_SSO_ADMIN_GROUPS',
    PULSE_ROLE_OPERATOR_GROUPS: 'VTM_SSO_EDITOR_GROUPS',
    PULSE_ROLE_VIEWER_GROUPS: 'VTM_SSO_READER_GROUPS',
    PULSE_LDAP_DEFAULT_ROLE: 'VTM_SSO_DEFAULT_ROLE',
    PULSE_SESSION_HOURS: 'VTM_SESSION_HOURS',
    PULSE_IDLE_MINUTES: 'VTM_IDLE_MINUTES',
    PULSE_DB_URL: 'DATABASE_URL',
    PULSE_DB_PASSWORD: 'POSTGRES_PASSWORD',
    PULSE_LOG_LEVEL: 'LOG_LEVEL',
    PULSE_PORT: 'PORT',
    PULSE_MAIL_DRY_RUN: 'MAIL_DRY_RUN',
  };
  for (const suffix of ['URL','BASE_DN','DOMAIN_SUFFIX','SERVICE_DN','SERVICE_PASSWORD','BIND_TEMPLATE','SEARCH_FILTER','TLS_VERIFY','CA_FILE','TIMEOUT_MS','MOCK_USERS']) {
    aliases['PULSE_LDAP_' + suffix] = 'VTM_LDAP_' + suffix;
  }
  for (const [key, alias] of Object.entries(aliases)) {
    if (env[key] !== undefined || env[key + '_FILE']) continue;
    if (env[alias] !== undefined) env[key] = env[alias];
    if (env[alias + '_FILE']) env[key + '_FILE'] = env[alias + '_FILE'];
  }
  env.PULSE_ADMINS ??= input.VTM_ADMINS ?? input.INITIAL_SUPER_ADMIN_SOEID;
  if (!env.PULSE_AUTH_MODE && (input.VTM_AUTH_MODE === 'ldap' || env.PULSE_LDAP_URL || env.PULSE_LDAP_MOCK_USERS)) {
    env.PULSE_AUTH_MODE = 'ldap';
  }
  return env;
}
