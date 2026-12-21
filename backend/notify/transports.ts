import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import nodemailer, { type Transporter } from 'nodemailer';
import type { RuntimeCatalog } from '../config/catalog.js';
import type { Settings } from '../config/settings.js';
import { resolveSecret } from '../config/secrets.js';
import type { Db } from '../db/db.js';
import { newId } from '../engine/support.js';
import { authHeaders, TokenCache } from '../probe/auth.js';
import { httpRequest } from '../probe/http.js';
import { errorCode, sanitizeText } from '../util/sanitize.js';

export interface MailMessage {
  jobId: string;
  /** Bare sender address. */
  from: string;
  /** Display form, e.g. "Orion Pulse <pulse@example.com>"; defaults to from. */
  fromHeader?: string;
  to: string[];
  subject: string;
  text: string;
  html?: string;
}

export interface SendResult {
  accepted: boolean;
  providerRef?: string;
  detail: string;
}

export interface Transport {
  readonly name: string;
  /** Check ids whose open incident means this transport is itself unhealthy (e.g. the monitored mail dispatcher). */
  readonly dependsOnChecks: string[];
  send(msg: MailMessage): Promise<SendResult>;
}

/** Local demo transport: stores the message for the dashboard preview and writes an .eml file. Never touches the network. */
export class CaptureTransport implements Transport {
  readonly name = 'capture';
  readonly dependsOnChecks: string[] = [];
  constructor(
    private db: Db,
    private dir: string,
    private now: () => number,
  ) {}
  async send(msg: MailMessage): Promise<SendResult> {
    const id = newId();
    await this.db.run('INSERT INTO captured_mail (id, job_id, at, recipients, subject, body) VALUES (?,?,?,?,?,?)', [id, msg.jobId, this.now(), JSON.stringify(msg.to), msg.subject, msg.text]);
    try {
      mkdirSync(this.dir, { recursive: true });
      const eml = [`Message-ID: <${msg.jobId}@orion-pulse>`, `From: ${msg.from}`, `To: ${msg.to.join(', ')}`, `Subject: ${msg.subject}`, `Date: ${new Date(this.now()).toUTCString()}`, 'Content-Type: text/plain; charset=utf-8', '', msg.text].join('\r\n');
      writeFileSync(join(this.dir, `${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}_${msg.jobId.slice(0, 8)}.eml`), eml);
    } catch {
      /* the database copy is authoritative */
    }
    return { accepted: true, providerRef: `capture:${id}`, detail: 'captured locally (demo); no email was sent' };
  }
}

export interface SmtpOptions {
  host: string;
  port: number;
  secure: boolean;
  requireTls: boolean;
  user?: string;
  pass?: string;
  ca?: string[];
}

/** Approved SMTP relay: the preferred route because it is independent of the monitored dispatcher. */
export class SmtpTransport implements Transport {
  readonly name = 'smtp';
  readonly dependsOnChecks: string[] = [];
  private transporter: Transporter;
  constructor(o: SmtpOptions) {
    if (!o.host) throw new Error('an SMTP host is required for the smtp transport');
    this.transporter = nodemailer.createTransport({
      host: o.host,
      port: o.port,
      secure: o.secure,
      requireTLS: o.requireTls,
      auth: o.user && o.pass ? { user: o.user, pass: o.pass } : undefined,
      tls: { rejectUnauthorized: true, ca: o.ca },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
  }
  async verify(): Promise<string> {
    const t = Date.now();
    await this.transporter.verify();
    return `SMTP relay answered and accepted the connection in ${Date.now() - t} ms`;
  }
  async send(msg: MailMessage): Promise<SendResult> {
    try {
      const info = await this.transporter.sendMail({ from: msg.fromHeader ?? msg.from, to: msg.to, subject: msg.subject, text: msg.text, html: msg.html, messageId: `<${msg.jobId}@orion-pulse>` });
      const rejected = (info.rejected ?? []).length;
      if (info.accepted?.length === 0) return { accepted: false, detail: `relay rejected all recipients` };
      return { accepted: true, providerRef: sanitizeText(info.messageId ?? '', 120), detail: `relay accepted (${sanitizeText(String(info.response ?? '').slice(0, 60))})${rejected ? `; ${rejected} recipient(s) rejected` : ''}` };
    } catch (e) {
      const code = errorCode(e);
      const rc = (e as { responseCode?: number }).responseCode;
      return { accepted: false, detail: `SMTP failure (${code}${rc ? ` ${rc}` : ''})` };
    }
  }
}

export interface ApiMailOptions {
  url: string;
  path: string;
  format: 'notification' | 'json';
  authType: 'basic' | 'bearer' | 'none';
  /** Resolved at send time so a rotated mounted Secret takes effect without a restart. */
  credentials: () => { user?: string; pass?: string };
  /** Optional authentication profile from the catalog (used instead of basic/bearer when set). */
  authProfile?: string;
  greeting: string;
  dependsOn: string[];
  catalog: RuntimeCatalog;
  env: NodeJS.ProcessEnv;
  secretsDir?: string;
  ca?: string[];
  now: () => number;
}

/**
 * HTTP mail service. Two request formats:
 *  - notification: the enterprise notification service used by other internal tools
 *    { sender, receiver ("a;b"), greeting, receiverName, cc, bcc, subject, emailMessage, isHtml }
 *  - json: { to[], subject, text, idempotencyKey }
 * Any 2xx is "accepted". The same Idempotency-Key header is sent on every retry of one job.
 */
export class ApiMailTransport implements Transport {
  readonly name = 'api';
  readonly dependsOnChecks: string[];
  private tokens = new TokenCache();
  constructor(private o: ApiMailOptions) {
    this.dependsOnChecks = o.dependsOn;
  }

  endpoint(): URL {
    const base = this.o.url.replace(/\/+$/, '');
    if (/\/send-e?-?mail(\/|$)/i.test(base) || !this.o.path) return new URL(base);
    return new URL(base + (this.o.path.startsWith('/') ? this.o.path : `/${this.o.path}`));
  }

  private async headers(): Promise<Record<string, string>> {
    const h: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/plain, */*' };
    if (this.o.authProfile) {
      Object.assign(
        h,
        await authHeaders(this.o.authProfile, this.o.catalog.authProfiles, { env: this.o.env, mode: this.o.catalog.mode, allowedHosts: this.o.catalog.network.allowedHosts, secretsDir: this.o.secretsDir, ca: this.o.ca, now: this.o.now, maxBytes: 65536 }, this.tokens, 10_000),
      );
      return h;
    }
    const { user, pass } = this.o.credentials();
    if (this.o.authType === 'basic' && user) h.authorization = `Basic ${Buffer.from(`${user}:${pass ?? ''}`).toString('base64')}`;
    if (this.o.authType === 'bearer' && pass) h.authorization = `Bearer ${pass}`;
    return h;
  }

  payload(msg: MailMessage): Record<string, unknown> {
    if (this.o.format === 'json') return { to: msg.to, subject: msg.subject, text: msg.text, idempotencyKey: msg.jobId };
    return {
      sender: msg.from,
      receiver: msg.to.join(';'),
      greeting: this.o.greeting,
      receiverName: '',
      cc: '',
      bcc: '',
      subject: msg.subject,
      emailMessage: msg.html ?? textToHtml(msg.text),
      isHtml: true,
    };
  }

  async verify(): Promise<string> {
    const t = Date.now();
    const u = new URL(this.o.url);
    const res = await httpRequest({ url: u, method: 'GET', headers: await this.headers(), timeoutMs: 10_000, maxBytes: 65536, ca: this.o.ca });
    const ms = Date.now() - t;
    if (res.status === 401 || res.status === 403) throw new Error(`reached the mail service in ${ms} ms, but it answered HTTP ${res.status}: check the user name and password`);
    return `reached the mail service in ${ms} ms (HTTP ${res.status}); use "Send test email" to confirm delivery`;
  }

  async send(msg: MailMessage): Promise<SendResult> {
    try {
      const res = await httpRequest({
        url: this.endpoint(),
        method: 'POST',
        headers: { ...(await this.headers()), 'idempotency-key': msg.jobId },
        body: JSON.stringify(this.payload(msg)),
        timeoutMs: 15_000,
        maxBytes: 65536,
        ca: this.o.ca,
      });
      if (res.status >= 200 && res.status < 300) {
        let ref = `http:${res.status}`;
        try {
          const d = JSON.parse(res.body.toString('utf8')) as Record<string, unknown>;
          const id = d.messageId ?? d.id ?? d.requestId ?? d.trackingId;
          if (typeof id === 'string' || typeof id === 'number') ref = sanitizeText(String(id), 120);
        } catch {
          /* plain-text answer */
        }
        return { accepted: true, providerRef: ref, detail: `mail service accepted (HTTP ${res.status})` };
      }
      const hint = res.status === 401 || res.status === 403 ? ': check the mail service user name and password' : res.status === 404 ? ': check the service URL and path' : '';
      return { accepted: false, detail: `mail service returned HTTP ${res.status}${hint}` };
    } catch (e) {
      return { accepted: false, detail: `mail service unreachable (${(e as { code?: string }).code ?? errorCode(e)})` };
    }
  }
}

/** Records the message as accepted without sending it. Local testing only; refused in production. */
export class DryRunTransport implements Transport {
  readonly name = 'dry-run';
  readonly dependsOnChecks: string[] = [];
  async send(): Promise<SendResult> {
    return { accepted: true, providerRef: 'dry-run', detail: 'dry run: recorded, not sent' };
  }
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Plain-text alert as HTML that keeps its alignment in every mail client. */
export function textToHtml(text: string): string {
  return `<div style="font-family:Consolas,'Courier New',monospace;font-size:13px;line-height:1.45;white-space:pre-wrap;color:#1f2328">${esc(text)}</div>`;
}
