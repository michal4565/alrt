import { applicationEnv } from './environment.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Mode } from './catalog.js';
import { resolveSecret } from './secrets.js';
import { resolveTimeZone } from '../util/time.js';

/**
 * Process settings. Precedence (highest first):
 *   1. real process environment (OpenShift ConfigMap/Secret env, PowerShell $env:)
 *   2. .env in the working directory (gitignored, local developer overrides)
 *   3. backend/mock/local.env (committed loopback demo values; local mode only)
 *   4. built-in defaults below
 */

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}

/** Builds the effective environment without mutating process.env. */
export function buildEnv(base: NodeJS.ProcessEnv, files: string[]): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {};
  for (const f of files) {
    if (existsSync(f)) Object.assign(merged, parseEnvFile(readFileSync(f, 'utf8')));
  }
  return { ...merged, ...base };
}

export type AuthMode = 'local' | 'ldap' | 'proxy' | 'oidc';

/** Directory sign-in. Same meaning as the variables of the other internal tools that sign in against the directory. */
export interface LdapSettings {
  url?: string;
  baseDn?: string;
  /** e.g. @corp.example.com: the person binds directly as user@domain (no service account). */
  domainSuffix: string;
  /** Service account that searches for the person before binding as them (preferred). */
  serviceDn?: string;
  servicePasswordEnv: string;
  /** e.g. CORP\\{username} or uid={username},ou=people,dc=example,dc=com */
  bindTemplate?: string;
  searchFilter: string;
  tlsVerify: boolean;
  caFile?: string;
  timeoutMs: number;
  /** Demo accounts id:password:role:Display Name, comma-separated. Ignored in production. */
  mockUsers: { id: string; password: string; role: 'viewer' | 'operator' | 'admin'; name: string }[];
  /** User IDs or emails that are always administrators (bootstrap). */
  adminUsers: string[];
  /** Role for a person in no configured group; empty means such people are refused. */
  defaultRole: 'viewer' | 'operator' | 'admin' | null;
}

export interface Settings {
  mode: Mode;
  host: string;
  port: number;
  opsPort: number | null;
  /** Address people use to open Pulse; used for links in alert emails. Empty when not set: emails then carry no link. */
  publicUrl: string;
  /** Seed catalog (and overlay) loaded into the database when its configuration tables are empty. */
  initialEnvironment?: string;
  catalogPath: string;
  overlayPath?: string;
  dbUrl?: string;
  /** PostgreSQL server details beyond the connection address. */
  database: DatabaseSettings;
  /**
   * Local store: an embedded PostgreSQL kept in this folder (data/pgdata on a laptop, the mounted
   * volume in OpenShift). Pulse always works from it, so it keeps running when the database is down.
   */
  embeddedDbDir: string;
  /**
   * Copying to the PostgreSQL server (PULSE_DATABASE). When on, changes are pushed in the
   * background every intervalMs over a short-lived connection; nothing is lost while it is down.
   */
  sync: { enabled: boolean; intervalMs: number; restoreWaitMs: number };
  /** Optional platform-level host allowlist; the allowlist edited in the UI can only narrow it. */
  hostCeiling: string[];
  secretsDir?: string;
  auth: {
    mode: AuthMode;
    localRole: 'viewer' | 'operator' | 'admin';
    proxyUserHeader: string;
    proxyGroupsHeader: string;
    proxySecretHeader: string;
    proxySecretEnv: string;
    oidcIssuer?: string;
    oidcAudience?: string;
    oidcJwksUrl?: string;
    groupsClaim: string;
    ldap: LdapSettings;
    sessionHours: number;
    idleMinutes: number;
    cookieName: string;
    viewerGroups: string[];
    operatorGroups: string[];
    adminGroups: string[];
  };
  metricsTokenEnv: string;
  mail: {
    transports: string[];
    from: string;
    smtpHost?: string;
    smtpPort: number;
    smtpSecure: boolean;
    smtpRequireTls: boolean;
    smtpUserEnv: string;
    smtpPasswordEnv: string;
    dispatcherUrl?: string;
    dispatcherAuthProfile?: string;
    dispatcherDependsOn: string[];
    /** HTTP mail service (notification service) defaults; editable in Settings. Credentials only from the environment. */
    apiUrl?: string;
    apiPath: string;
    apiAuthType: 'basic' | 'bearer' | 'none';
    apiUserEnv: string;
    apiPasswordEnv: string;
    apiFormat: 'notification' | 'json';
    greeting: string;
    fromName: string;
    dryRun: boolean;
    maxAttempts: number;
    captureDir: string;
  };
  caFile?: string;
  retention: { resultsDays: number; historyDays: number };
  gapFaultIntervals: number;
  /** Deployment time zone for emails, the digest and "server time" (IANA name, e.g. America/Chicago). */
  timeZone: string;
  /** The daily low-importance digest is sent once a day from this hour, in digestZone. */
  digest: { hour: number; zone: string };
  manualRunCooldownMs: number;
  demoControls: boolean;
  mockPort: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  leaseTtlMs: number;
  /**
   * Optional source of real traffic per API. When prometheusUrl is unset, the dashboard shows
   * Pulse's own check volume instead and says so.
   */
  usage: {
    prometheusUrl?: string;
    requestsQuery: string;
    errorsQuery: string;
    label: string;
    tokenEnv: string;
    sourceName: string;
  };
}

export interface DatabaseSettings {
  /** Schema that holds the Pulse tables (POSTGRES_SCHEMA). Created if missing. */
  schema?: string;
  /** Role to switch to after connecting (POSTGRES_SET_ROLE), for databases that grant rights to an owner role. */
  setRole?: string;
  /** DATABASE_SSL: '' (no TLS unless a CA file is given), require/true, or no-verify. */
  sslMode: string;
  /** POSTGRES_SSL_CA_FILE: CA certificate that signed the database server certificate. */
  sslCaFile?: string;
  /** POSTGRES_SSL_CHECK_IDENTITY: also check that the certificate names the host (default true). */
  sslCheckIdentity: boolean;
  /** POSTGRES_SSL_VERIFY: auto (default: verify, fall back with a warning), true (always verify) or false (never). */
  sslVerify: string;
}

/**
 * Connection address for the PostgreSQL server: PULSE_DB_URL (or DATABASE_URL), otherwise built from
 * POSTGRES_HOSTNAME, POSTGRES_PORT, POSTGRES_DATABASE and POSTGRES_USER. The password is never put in
 * the address; it is read separately from PULSE_DB_PASSWORD or POSTGRES_PASSWORD.
 */
export function databaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  if (env.PULSE_DB_URL) return env.PULSE_DB_URL;
  const host = env.POSTGRES_HOSTNAME || env.POSTGRES_HOST;
  if (!host) return undefined;
  const user = encodeURIComponent(env.POSTGRES_USER || 'postgres');
  const port = env.POSTGRES_PORT || '5432';
  return `postgres://${user}@${host}:${port}/${encodeURIComponent(env.POSTGRES_DATABASE || 'postgres')}`;
}

/** PULSE_DATABASE: on / off (also true/false, yes/no, 1/0). Undefined when not set or not understood. */
export function databaseSwitch(v: string | undefined): boolean | undefined {
  const s = (v ?? '').trim().toLowerCase();
  if (/^(on|true|yes|1|enabled?)$/.test(s)) return true;
  if (/^(off|false|no|0|disabled?)$/.test(s)) return false;
  return undefined;
}

const list = (v?: string) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);
const int = (v: string | undefined, d: number) => (v && /^\d+$/.test(v) ? Number(v) : d);
const bool = (v: string | undefined, d: boolean) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));

export class SettingsError extends Error {}

/** id:password:role:Display Name, comma-separated; local demo only. */
export function parseMockUsers(v: string | undefined): LdapSettings['mockUsers'] {
  return list(v)
    .map((x) => {
      const [id = '', password = '', role = 'viewer', ...name] = x.split(':');
      const r = role.trim() === 'editor' ? 'operator' : role.trim();
      return { id: id.trim().toLowerCase(), password, role: (['viewer', 'operator', 'admin'].includes(r) ? r : 'viewer') as 'viewer', name: name.join(':').trim() };
    })
    .filter((u) => u.id && u.password);
}

/** Missing directory settings, by variable name. */
export function ldapProblems(l: LdapSettings, env: NodeJS.ProcessEnv, secretsDir?: string): string[] {
  const out: string[] = [];
  if (l.mockUsers.length) return out;
  if (!l.url) out.push('PULSE_LDAP_URL');
  if (!l.baseDn) out.push('PULSE_LDAP_BASE_DN');
  const pw = !!resolveSecret(l.servicePasswordEnv, env, secretsDir);
  if (l.serviceDn || pw) {
    if (!l.serviceDn) out.push('PULSE_LDAP_SERVICE_DN');
    if (!pw) out.push('PULSE_LDAP_SERVICE_PASSWORD');
  } else if (!l.domainSuffix && !l.bindTemplate) out.push('PULSE_LDAP_SERVICE_DN + PULSE_LDAP_SERVICE_PASSWORD, or PULSE_LDAP_DOMAIN_SUFFIX / PULSE_LDAP_BIND_TEMPLATE');
  if (l.url && !/^ldaps?:\/\//i.test(l.url)) out.push('PULSE_LDAP_URL starting with ldap:// or ldaps://');
  return out;
}

export function loadSettings(input: NodeJS.ProcessEnv): Settings {
  const env = applicationEnv(input);
  const mode: Mode = (env.PULSE_MODE ?? (env.NODE_ENV === 'production' ? 'production' : 'local')) as Mode;
  if (mode !== 'local' && mode !== 'production') throw new SettingsError(`PULSE_MODE must be local or production (got ${env.PULSE_MODE})`);
  const local = mode === 'local';
  const port = int(env.PULSE_PORT, 3626);
  const zone = resolveTimeZone(env.PULSE_TIMEZONE, env.TZ);
  const defaultRole = env.PULSE_LDAP_DEFAULT_ROLE ?? (env.PULSE_AUTH_MODE === 'ldap' ? 'reader' : 'none');
  const s: Settings = {
    mode,
    host: env.PULSE_HOST ?? (local ? '127.0.0.1' : '0.0.0.0'),
    port,
    opsPort: local ? null : int(env.PULSE_OPS_PORT, 9090),
    publicUrl: (env.PULSE_PUBLIC_URL ?? (local ? `http://127.0.0.1:${port}` : '')).replace(/\/$/, ''),
    initialEnvironment: !local && !env.PULSE_CATALOG && !env.PULSE_CATALOG_OVERLAY ? env.PULSE_ENVIRONMENT : undefined,
    catalogPath: env.PULSE_CATALOG ?? (local ? 'backend/mock/catalog.yaml' : '/etc/orion-pulse/catalog.yaml'),
    overlayPath: env.PULSE_CATALOG_OVERLAY || undefined,
    dbUrl: databaseUrl(env),
    database: {
      schema: (env.POSTGRES_SCHEMA || env.DATABASE_SCHEMA || '').trim() || undefined,
      setRole: (env.POSTGRES_SET_ROLE || '').trim() || undefined,
      sslMode: (env.DATABASE_SSL ?? env.POSTGRES_SSL ?? '').trim(),
      sslCaFile: (env.POSTGRES_SSL_CA_FILE || '').trim() || undefined,
      sslCheckIdentity: bool(env.POSTGRES_SSL_CHECK_IDENTITY, true),
      sslVerify: (env.POSTGRES_SSL_VERIFY || 'auto').trim(),
    },
    embeddedDbDir: env.PULSE_EMBEDDED_DB_DIR ?? join(env.PULSE_DATA_DIR ?? (local ? 'data' : '/var/lib/orion-pulse'), 'pgdata'),
    sync: {
      enabled: databaseSwitch(env.PULSE_DATABASE) ?? !!databaseUrl(env),
      intervalMs: int(env.PULSE_DB_SYNC_SECONDS, 300) * 1000,
      restoreWaitMs: int(env.PULSE_DB_RESTORE_WAIT_SECONDS, local ? 10 : 120) * 1000,
    },
    hostCeiling: list(env.PULSE_HOST_ALLOWLIST),
    secretsDir: env.PULSE_SECRETS_DIR || undefined,
    auth: {
      mode: (env.PULSE_AUTH_MODE ?? (local ? 'local' : '')) as AuthMode,
      localRole: (env.PULSE_LOCAL_ROLE === 'reader' ? 'viewer' : env.PULSE_LOCAL_ROLE === 'editor' ? 'operator' : env.PULSE_LOCAL_ROLE ?? 'admin') as Settings['auth']['localRole'],
      proxyUserHeader: (env.PULSE_PROXY_USER_HEADER ?? 'x-forwarded-user').toLowerCase(),
      proxyGroupsHeader: (env.PULSE_PROXY_GROUPS_HEADER ?? 'x-forwarded-groups').toLowerCase(),
      proxySecretHeader: (env.PULSE_PROXY_SECRET_HEADER ?? 'x-pulse-proxy-secret').toLowerCase(),
      proxySecretEnv: 'PULSE_PROXY_SECRET',
      oidcIssuer: env.PULSE_OIDC_ISSUER || undefined,
      oidcAudience: env.PULSE_OIDC_AUDIENCE || undefined,
      oidcJwksUrl: env.PULSE_OIDC_JWKS_URL || undefined,
      groupsClaim: env.PULSE_OIDC_GROUPS_CLAIM ?? 'groups',
      ldap: {
        url: env.PULSE_LDAP_URL || undefined,
        baseDn: env.PULSE_LDAP_BASE_DN || undefined,
        domainSuffix: env.PULSE_LDAP_DOMAIN_SUFFIX ?? '',
        serviceDn: env.PULSE_LDAP_SERVICE_DN || undefined,
        servicePasswordEnv: 'PULSE_LDAP_SERVICE_PASSWORD',
        bindTemplate: env.PULSE_LDAP_BIND_TEMPLATE || undefined,
        searchFilter: env.PULSE_LDAP_SEARCH_FILTER || '(sAMAccountName={username})',
        tlsVerify: bool(env.PULSE_LDAP_TLS_VERIFY, true),
        caFile: env.PULSE_LDAP_CA_FILE || undefined,
        timeoutMs: int(env.PULSE_LDAP_TIMEOUT_MS, 10_000),
        mockUsers: local ? parseMockUsers(env.PULSE_LDAP_MOCK_USERS) : [],
        adminUsers: list(env.PULSE_ADMINS).map((x) => x.toLowerCase()),
        defaultRole: defaultRole === 'reader' || defaultRole === 'viewer' ? 'viewer' : defaultRole === 'editor' || defaultRole === 'operator' ? 'operator' : defaultRole === 'admin' ? 'admin' : null,
      },
      sessionHours: int(env.PULSE_SESSION_HOURS, 12),
      idleMinutes: int(env.PULSE_IDLE_MINUTES, 120),
      cookieName: 'pulse_session',
      viewerGroups: list(env.PULSE_ROLE_VIEWER_GROUPS),
      operatorGroups: list(env.PULSE_ROLE_OPERATOR_GROUPS),
      adminGroups: list(env.PULSE_ROLE_ADMIN_GROUPS),
    },
    metricsTokenEnv: 'PULSE_METRICS_TOKEN',
    mail: {
      transports: list(env.PULSE_MAIL_TRANSPORTS ?? (local ? 'capture' : env.PULSE_MAIL_API_URL || env.NOTIFICATION_MAIL_URL ? 'api' : 'smtp')),
      from: env.PULSE_MAIL_FROM ?? env.NOTIFICATION_DEFAULT_SENDER ?? 'orion-pulse@localhost.invalid',
      smtpHost: env.SMTP_HOST || undefined,
      smtpPort: int(env.SMTP_PORT, 587),
      smtpSecure: bool(env.SMTP_SECURE, false),
      smtpRequireTls: bool(env.SMTP_REQUIRE_TLS, true),
      smtpUserEnv: 'SMTP_USER',
      smtpPasswordEnv: 'SMTP_PASSWORD',
      dispatcherUrl: env.PULSE_DISPATCHER_URL || undefined,
      dispatcherAuthProfile: env.PULSE_DISPATCHER_AUTH_PROFILE || undefined,
      dispatcherDependsOn: list(env.PULSE_DISPATCHER_DEPENDS_ON),
      apiUrl: (env.PULSE_MAIL_API_URL ?? env.NOTIFICATION_MAIL_URL) || undefined,
      apiPath: env.PULSE_MAIL_API_PATH ?? env.NOTIFICATION_MAIL_PATH ?? '/send-mail/v3',
      apiAuthType: (['basic', 'bearer', 'none'].includes((env.PULSE_MAIL_API_AUTH_TYPE ?? env.NOTIFICATION_AUTH_TYPE ?? 'basic').toLowerCase()) ? (env.PULSE_MAIL_API_AUTH_TYPE ?? env.NOTIFICATION_AUTH_TYPE ?? 'basic').toLowerCase() : 'basic') as Settings['mail']['apiAuthType'],
      apiUserEnv: env.PULSE_MAIL_API_USERNAME || env.PULSE_MAIL_API_USERNAME_FILE ? 'PULSE_MAIL_API_USERNAME' : 'NOTIFICATION_EMAIL_USERNAME',
      apiPasswordEnv: env.PULSE_MAIL_API_PASSWORD || env.PULSE_MAIL_API_PASSWORD_FILE ? 'PULSE_MAIL_API_PASSWORD' : 'NOTIFICATION_EMAIL_PASSWORD',
      apiFormat: env.PULSE_MAIL_API_FORMAT === 'json' ? 'json' : 'notification',
      greeting: env.PULSE_MAIL_GREETING ?? env.NOTIFICATION_GREETING ?? 'Hello',
      fromName: env.PULSE_MAIL_FROM_NAME ?? 'Orion Pulse',
      dryRun: bool(env.PULSE_MAIL_DRY_RUN, false),
      maxAttempts: int(env.PULSE_MAIL_MAX_ATTEMPTS, 6),
      captureDir: env.PULSE_MAIL_CAPTURE_DIR ?? 'data/mail',
    },
    caFile: env.PULSE_CA_FILE || undefined,
    retention: { resultsDays: int(env.PULSE_RETENTION_RESULTS_DAYS, 30), historyDays: int(env.PULSE_RETENTION_HISTORY_DAYS, 365) },
    gapFaultIntervals: int(env.PULSE_GAP_FAULT_INTERVALS, 5),
    timeZone: zone ?? 'UTC',
    // PULSE_DIGEST_HOUR is in the deployment time zone; the older PULSE_DIGEST_HOUR_UTC is still honoured.
    digest: env.PULSE_DIGEST_HOUR === undefined && env.PULSE_DIGEST_HOUR_UTC !== undefined
      ? { hour: int(env.PULSE_DIGEST_HOUR_UTC, 8), zone: 'UTC' }
      : { hour: int(env.PULSE_DIGEST_HOUR, 8), zone: zone ?? 'UTC' },
    manualRunCooldownMs: int(env.PULSE_MANUAL_RUN_COOLDOWN_SEC, 60) * 1000,
    demoControls: local && bool(env.PULSE_DEMO_CONTROLS, true),
    mockPort: int(env.PULSE_MOCK_PORT, 3627),
    logLevel: (env.PULSE_LOG_LEVEL ?? 'info') as Settings['logLevel'],
    leaseTtlMs: int(env.PULSE_LEASE_TTL_SEC, 30) * 1000,
    usage: {
      prometheusUrl: env.PULSE_USAGE_PROMETHEUS_URL?.replace(/\/$/, '') || undefined,
      requestsQuery: env.PULSE_USAGE_REQUESTS_QUERY || 'sum by (route) (rate(haproxy_backend_http_responses_total[5m]))',
      errorsQuery: env.PULSE_USAGE_ERRORS_QUERY || 'sum by (route) (rate(haproxy_backend_http_responses_total{code="5xx"}[5m]))',
      label: env.PULSE_USAGE_LABEL || 'route',
      tokenEnv: 'PULSE_USAGE_TOKEN',
      sourceName: env.PULSE_USAGE_SOURCE_NAME || 'Prometheus',
    },
  };
  if (!zone) throw new SettingsError(`refusing to start:\n  - PULSE_TIMEZONE / TZ is not a known time zone (use an IANA name such as America/Chicago)`);
  validateSettings(s, env);
  return s;
}

/** Fails closed: production refuses to start without authentication, Postgres and a real transport. */
export function validateSettings(s: Settings, env: NodeJS.ProcessEnv): void {
  const errs: string[] = [];
  if (s.mode === 'production') {
    if (s.auth.mode === 'local' || !['ldap', 'proxy', 'oidc'].includes(s.auth.mode)) errs.push('PULSE_AUTH_MODE must be ldap, proxy or oidc in production');
    if (s.auth.mode === 'ldap') for (const m of ldapProblems(s.auth.ldap, env, s.secretsDir)) errs.push(`LDAP sign-in needs ${m}`);
    if (env.PULSE_LDAP_MOCK_USERS) errs.push('PULSE_LDAP_MOCK_USERS (demo accounts) is not allowed in production');
    if (s.mail.dryRun) errs.push('PULSE_MAIL_DRY_RUN is not allowed in production: alerts would not be delivered');
    if (s.auth.mode === 'proxy' && !env.PULSE_PROXY_SECRET && !env.PULSE_PROXY_SECRET_FILE) errs.push('PULSE_PROXY_SECRET is required for proxy authentication');
    if (s.auth.mode === 'oidc' && (!s.auth.oidcIssuer || !s.auth.oidcAudience || !s.auth.oidcJwksUrl)) errs.push('PULSE_OIDC_ISSUER, PULSE_OIDC_AUDIENCE and PULSE_OIDC_JWKS_URL are required for oidc authentication');
    if (!s.auth.viewerGroups.length && !s.auth.operatorGroups.length && !s.auth.adminGroups.length && !s.auth.ldap.adminUsers.length && !(s.auth.mode === 'ldap' && s.auth.ldap.defaultRole)) errs.push('at least one of PULSE_ROLE_VIEWER_GROUPS / PULSE_ROLE_OPERATOR_GROUPS / PULSE_ROLE_ADMIN_GROUPS is required');
    if (!s.dbUrl && databaseSwitch(env.PULSE_DATABASE) !== false)
      errs.push('a PostgreSQL server is required in production: set POSTGRES_HOSTNAME, POSTGRES_DATABASE and POSTGRES_USER (or set PULSE_DATABASE=off to keep data on the volume only)');
    if (s.mail.transports.includes('capture')) errs.push('the capture mail transport is for local demo only');
  }
  if (env.PULSE_DATABASE !== undefined && env.PULSE_DATABASE !== '' && databaseSwitch(env.PULSE_DATABASE) === undefined) errs.push('PULSE_DATABASE must be on or off');
  if (s.sync.enabled && !s.dbUrl) errs.push('PULSE_DATABASE=on needs POSTGRES_HOSTNAME, POSTGRES_DATABASE and POSTGRES_USER (or PULSE_DB_URL)');
  if (s.sync.intervalMs < 60_000 || s.sync.intervalMs > 3_600_000) errs.push('PULSE_DB_SYNC_SECONDS must be between 60 and 3600');
  if (!['local', 'ldap', 'proxy', 'oidc'].includes(s.auth.mode)) errs.push('invalid PULSE_AUTH_MODE (local, ldap, proxy or oidc)');
  if (s.mode === 'local' && s.auth.mode === 'ldap' && !s.auth.ldap.mockUsers.length) for (const m of ldapProblems(s.auth.ldap, env, s.secretsDir)) errs.push(`LDAP sign-in needs ${m}`);
  if (s.mail.apiUrl && !/^https?:\/\//i.test(s.mail.apiUrl)) errs.push('PULSE_MAIL_API_URL must start with http:// or https://');
  if (s.usage.prometheusUrl) {
    let u: URL | null = null;
    try {
      u = new URL(s.usage.prometheusUrl);
    } catch {
      errs.push('PULSE_USAGE_PROMETHEUS_URL is not a valid URL');
    }
    if (u && s.mode === 'production' && u.protocol !== 'https:') errs.push('PULSE_USAGE_PROMETHEUS_URL must use https in production');
    if (u && (u.username || u.password || u.search)) errs.push('PULSE_USAGE_PROMETHEUS_URL must not contain credentials or a query string; use PULSE_USAGE_TOKEN');
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,60}$/.test(s.usage.label)) errs.push('PULSE_USAGE_LABEL must be a Prometheus label name');
  if ((s.auth.mode === 'local' || s.auth.ldap.mockUsers.length) && !['127.0.0.1', '::1'].includes(s.host)) errs.push('Local sign-in requires a loopback PULSE_HOST');
  if (s.auth.ldap.mockUsers.length && s.auth.ldap.url) errs.push('Remove PULSE_LDAP_MOCK_USERS when configuring a real directory');
  if (s.database.schema && !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(s.database.schema)) errs.push('POSTGRES_SCHEMA must be a plain schema name (letters, digits, underscore)');
  if (s.database.setRole && !/^[A-Za-z_][A-Za-z0-9_$-]{0,62}$/.test(s.database.setRole)) errs.push('POSTGRES_SET_ROLE is not a valid role name');
  if (s.publicUrl && !/^https?:\/\/[^\s]+$/i.test(s.publicUrl)) errs.push('PULSE_PUBLIC_URL must start with http:// or https://');
  if (s.digest.hour < 0 || s.digest.hour > 23) errs.push('PULSE_DIGEST_HOUR must be 0-23');
  if (!['viewer', 'operator', 'admin'].includes(s.auth.localRole)) errs.push('PULSE_LOCAL_ROLE must be reader, editor or admin (viewer and operator also accepted)');
  for (const t of s.mail.transports) if (!['smtp', 'api', 'dispatcher', 'capture'].includes(t)) errs.push(`unknown mail transport "${t}"`);
  if (errs.length) throw new SettingsError(`refusing to start:\n  - ${errs.join('\n  - ')}`);
}
