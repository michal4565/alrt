import { validateText, type AlertText } from './alertText.js';
import type { RuntimeCatalog } from '../config/catalog.js';
import type { Settings } from '../config/settings.js';
import { resolveSecret } from '../config/secrets.js';
import type { Db } from '../db/db.js';
import { ApiMailTransport, CaptureTransport, DryRunTransport, SmtpTransport, type Transport } from './transports.js';

/**
 * Email delivery settings. Defaults come from the environment (ConfigMap); administrators change
 * them in Settings → Email, and the saved values are kept in app_settings with a version and the
 * person who changed them. Credentials are never stored here: SMTP_USER / SMTP_PASSWORD and the
 * mail service user name and password stay in the environment or mounted Secret files, and the
 * screen only shows whether each one is present.
 */

export type TransportName = 'smtp' | 'api' | 'capture';

export interface MailConfig {
  templates: AlertText;
  /** Tried in this order; the first one that accepts the message wins. */
  transports: TransportName[];
  dryRun: boolean;
  fromAddress: string;
  fromName: string;
  smtp: { host: string; port: number; secure: boolean; requireTls: boolean };
  api: { url: string; path: string; format: 'notification' | 'json'; authType: 'basic' | 'bearer' | 'none'; authProfile: string; greeting: string; dependsOn: string[] };
}

export const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const KEY = 'mail';

export function mailDefaults(s: Settings): MailConfig {
  const names = s.mail.transports.map((t) => (t === 'dispatcher' ? 'api' : t)).filter((t): t is TransportName => ['smtp', 'api', 'capture'].includes(t));
  return {
    transports: [...new Set(names)],
    templates: {},
    dryRun: s.mail.dryRun,
    fromAddress: s.mail.from,
    fromName: s.mail.fromName,
    smtp: { host: s.mail.smtpHost ?? '', port: s.mail.smtpPort, secure: s.mail.smtpSecure, requireTls: s.mail.smtpRequireTls },
    api: {
      url: s.mail.apiUrl ?? s.mail.dispatcherUrl ?? '',
      path: s.mail.apiUrl ? s.mail.apiPath : '',
      format: s.mail.apiUrl ? s.mail.apiFormat : s.mail.dispatcherUrl ? 'json' : s.mail.apiFormat,
      authType: s.mail.apiAuthType,
      authProfile: s.mail.dispatcherAuthProfile ?? '',
      greeting: s.mail.greeting,
      dependsOn: s.mail.dispatcherDependsOn,
    },
  };
}

export interface MailStatus {
  config: MailConfig;
  defaults: MailConfig;
  version: number;
  updatedAt: string | null;
  updatedBy: string | null;
  secrets: { smtpUser: boolean; smtpPassword: boolean; apiUser: boolean; apiPassword: boolean; names: Record<string, string> };
  problems: string[];
  allowCapture: boolean;
  active: string[];
}

export class MailSettingsError extends Error {}

export class MailSettings {
  constructor(
    private db: Db,
    private s: Settings,
    private env: NodeJS.ProcessEnv,
  ) {}

  private secret(name: string): string | undefined {
    return resolveSecret(name, this.env, this.s.secretsDir);
  }

  async load(): Promise<{ config: MailConfig; version: number; updatedAt: number | null; updatedBy: string | null }> {
    const row = await this.db.get<{ v: string; version: number; updated_at: number; updated_by: string }>('SELECT * FROM app_settings WHERE k = ?', [KEY]);
    const d = mailDefaults(this.s);
    if (!row) return { config: d, version: 0, updatedAt: null, updatedBy: null };
    const saved = JSON.parse(row.v) as Partial<MailConfig>;
    return {
      config: { ...d, ...saved, smtp: { ...d.smtp, ...saved.smtp }, api: { ...d.api, ...saved.api } },
      version: Number(row.version),
      updatedAt: Number(row.updated_at),
      updatedBy: row.updated_by,
    };
  }

  problems(c: MailConfig): string[] {
    const p: string[] = [];
    const prod = this.s.mode === 'production';
    if (c.dryRun) {
      if (prod) p.push('Dry run is not allowed in production: alerts would not be delivered.');
      return p;
    }
    if (!c.transports.length) p.push('Choose at least one way to send email.');
    if (!EMAIL_RE.test(c.fromAddress)) p.push(`The sender address "${c.fromAddress}" is not a valid email address.`);
    if (c.transports.includes('capture') && prod) p.push('Local capture is for the local demo only.');
    if (c.transports.includes('smtp')) {
      if (!c.smtp.host) p.push('SMTP relay: enter the host name.');
      if (!(c.smtp.port > 0 && c.smtp.port < 65536)) p.push('SMTP relay: the port must be between 1 and 65535.');
    }
    if (c.transports.includes('api')) {
      if (!c.api.url) p.push('Mail service: enter the service URL.');
      else if (!/^https?:\/\//i.test(c.api.url)) p.push('Mail service: the URL must start with https:// (or http:// locally).');
      else if (prod && !/^https:\/\//i.test(c.api.url)) p.push('Mail service: production requires https.');
      if (!c.api.authProfile && c.api.authType === 'basic' && !this.secret(this.s.mail.apiUserEnv)) p.push(`Mail service: ${this.s.mail.apiUserEnv} is not set on the server.`);
      if (!c.api.authProfile && c.api.authType !== 'none' && !this.secret(this.s.mail.apiPasswordEnv)) p.push(`Mail service: ${this.s.mail.apiPasswordEnv} is not set on the server.`);
    }
    return p;
  }

  async status(active: string[]): Promise<MailStatus> {
    const cur = await this.load();
    return {
      config: cur.config,
      defaults: mailDefaults(this.s),
      version: cur.version,
      updatedAt: cur.updatedAt ? new Date(cur.updatedAt).toISOString() : null,
      updatedBy: cur.updatedBy,
      secrets: {
        smtpUser: !!this.secret(this.s.mail.smtpUserEnv),
        smtpPassword: !!this.secret(this.s.mail.smtpPasswordEnv),
        apiUser: !!this.secret(this.s.mail.apiUserEnv),
        apiPassword: !!this.secret(this.s.mail.apiPasswordEnv),
        names: { smtpUser: this.s.mail.smtpUserEnv, smtpPassword: this.s.mail.smtpPasswordEnv, apiUser: this.s.mail.apiUserEnv, apiPassword: this.s.mail.apiPasswordEnv },
      },
      problems: this.problems(cur.config),
      allowCapture: this.s.mode === 'local',
      active,
    };
  }

  /** Validates and stores a change. Rejects a stale version so two administrators cannot overwrite each other. */
  async save(input: unknown, ifVersion: number | undefined, by: string, now: number): Promise<{ config: MailConfig; version: number }> {
    const cur = await this.load();
    if (ifVersion !== undefined && ifVersion !== cur.version) throw new MailSettingsError('conflict');
    const next = sanitize(input, cur.config, this.s.mode === 'local');
    const problems = this.problems(next);
    if (problems.length) throw new MailSettingsError(problems.join(' '));
    const version = cur.version + 1;
    await this.db.run(
      `INSERT INTO app_settings (k, v, version, updated_at, updated_by) VALUES (?,?,?,?,?)
       ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, version = EXCLUDED.version, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`,
      [KEY, JSON.stringify(next), version, now, by],
    );
    return { config: next, version };
  }

  async reset(): Promise<void> {
    await this.db.run('DELETE FROM app_settings WHERE k = ?', [KEY]);
  }

  /** Builds the transports for a configuration. A transport that cannot be built is reported, not thrown. */
  build(c: MailConfig, deps: { db: Db; catalog: RuntimeCatalog; now: () => number; ca?: string[] }): { transports: Transport[]; errors: string[] } {
    if (c.dryRun) return { transports: [new DryRunTransport()], errors: [] };
    const out: Transport[] = [];
    const errors: string[] = [];
    for (const name of c.transports) {
      try {
        if (name === 'capture') {
          if (this.s.mode !== 'local') throw new Error('capture is for the local demo only');
          out.push(new CaptureTransport(deps.db, this.s.mail.captureDir, deps.now));
        }
        if (name === 'smtp') {
          out.push(
            new SmtpTransport({
              ...c.smtp,
              user: this.secret(this.s.mail.smtpUserEnv),
              pass: this.secret(this.s.mail.smtpPasswordEnv),
              ca: deps.ca,
            }),
          );
        }
        if (name === 'api') {
          if (!c.api.url) throw new Error('the mail service URL is not set');
          out.push(
            new ApiMailTransport({
              ...c.api,
              authProfile: c.api.authProfile || undefined,
              credentials: () => ({ user: this.secret(this.s.mail.apiUserEnv), pass: this.secret(this.s.mail.apiPasswordEnv) }),
              catalog: deps.catalog,
              env: this.env,
              secretsDir: this.s.secretsDir,
              ca: deps.ca,
              now: deps.now,
            }),
          );
        }
      } catch (e) {
        errors.push(`${name}: ${(e as Error).message}`);
      }
    }
    return { transports: out, errors };
  }
}

export function fromHeader(c: MailConfig): string {
  const name = c.fromName.replace(/[<>"\r\n]/g, '').trim();
  return name ? `"${name}" <${c.fromAddress}>` : c.fromAddress;
}

const str = (v: unknown, d: string, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : d);
const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);

function sanitize(input: unknown, cur: MailConfig, allowCapture: boolean): MailConfig {
  if (!input || typeof input !== 'object') throw new MailSettingsError('expected an object');
  const i = input as Partial<MailConfig> & { smtp?: Partial<MailConfig['smtp']>; api?: Partial<MailConfig['api']> };
  const transports = Array.isArray(i.transports) ? [...new Set(i.transports.map(String))] : cur.transports;
  for (const t of transports) {
    if (!['smtp', 'api', 'capture'].includes(t)) throw new MailSettingsError(`unknown way of sending "${t}"`);
    if (t === 'capture' && !allowCapture) throw new MailSettingsError('Local capture is for the local demo only.');
  }
  const port = Number(i.smtp?.port ?? cur.smtp.port);
  const fmt = i.api?.format ?? cur.api.format;
  const auth = i.api?.authType ?? cur.api.authType;
  if (!['notification', 'json'].includes(fmt)) throw new MailSettingsError('unknown request format');
  if (!['basic', 'bearer', 'none'].includes(auth)) throw new MailSettingsError('unknown authentication type');
  const path = str(i.api?.path, cur.api.path, 200);
  if (path && !/^\/[A-Za-z0-9._~/-]*$/.test(path)) throw new MailSettingsError('Mail service: the path must start with / and contain no query string.');
  const url = str(i.api?.url, cur.api.url, 500);
  if (url) {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new MailSettingsError('Mail service: the URL is not valid.');
    }
    if (u.username || u.password || u.search) throw new MailSettingsError('Mail service: the URL must not contain credentials or a query string.');
  }
  const host = str(i.smtp?.host, cur.smtp.host, 255);
  if (host && !/^[A-Za-z0-9.-]+$/.test(host)) throw new MailSettingsError('SMTP relay: the host name is not valid.');
  const dependsOn = Array.isArray(i.api?.dependsOn) ? i.api!.dependsOn.map(String).filter((x) => /^[a-z0-9][a-z0-9._-]{0,80}$/.test(x)) : cur.api.dependsOn;
  return {
    templates: validateText(i.templates ?? cur.templates),
    transports: transports as TransportName[],
    dryRun: bool(i.dryRun, cur.dryRun),
    fromAddress: str(i.fromAddress, cur.fromAddress, 254),
    fromName: str(i.fromName, cur.fromName, 80),
    smtp: { host, port: Number.isFinite(port) ? Math.trunc(port) : cur.smtp.port, secure: bool(i.smtp?.secure, cur.smtp.secure), requireTls: bool(i.smtp?.requireTls, cur.smtp.requireTls) },
    api: {
      url,
      path,
      format: fmt as MailConfig['api']['format'],
      authType: auth as MailConfig['api']['authType'],
      authProfile: str(i.api?.authProfile, cur.api.authProfile, 80),
      greeting: str(i.api?.greeting, cur.api.greeting, 80),
      dependsOn,
    },
  };
}
