import { editableEvents, previewAlert, validateText } from '../notify/alertText.js';
import type { NotifyEvent } from '../notify/templates.js';
import type { Request } from 'express';
import { publicUser, ROLE_LABEL, type UserRole } from '../auth/users.js';
import { audit } from '../engine/support.js';
import { EMAIL_RE, MailSettingsError, fromHeader } from '../notify/mailSettings.js';
import type { Transport } from '../notify/transports.js';
import { sanitizeText } from '../util/sanitize.js';
import { zonedText } from '../util/time.js';
import { HttpError, wrap, type ApiContext } from '../http/shared.js';

const ROLES: UserRole[] = ['viewer', 'operator', 'admin'];

export function createAccessController(ctx: ApiContext) {
  const { db, clock, settings } = ctx;
  const auditReq = (req: Request, action: string, target: string | null, detail: Record<string, unknown>) => audit(db, clock.now(), req.actor!, action, target, detail, req.correlationId);

  // ------------------------------------------------------------------ people
  const listUsers = wrap(async function listUsers(_req, res) {
    const now = clock.now();
    const sessions = await ctx.users.activeSessions(now);
    res.json({
      items: (await ctx.users.list()).map(publicUser),
      sessions: sessions.map((s) => ({ id: s.id, username: s.username, createdAt: new Date(Number(s.created_at)).toISOString(), lastSeenAt: new Date(Number(s.last_seen_at)).toISOString(), ip: s.ip, via: s.via })),
      roles: ROLE_LABEL,
      mode: settings.auth.mode,
      groups: { admin: settings.auth.adminGroups, operator: settings.auth.operatorGroups, viewer: settings.auth.viewerGroups },
      bootstrapAdmins: settings.auth.ldap.adminUsers,
      defaultRole: settings.auth.ldap.defaultRole,
    });
  });

  const userBody = (b: Record<string, unknown>) => {
    const email = b.email === undefined ? undefined : b.email === null || b.email === '' ? null : String(b.email).trim().toLowerCase();
    if (email && !EMAIL_RE.test(email)) throw new HttpError(400, `"${email}" is not a valid email address`);
    const name = b.name === undefined ? undefined : b.name === null ? null : sanitizeText(String(b.name), 120) || null;
    const note = b.note === undefined ? undefined : b.note === null ? null : sanitizeText(String(b.note), 300) || null;
    return { email, name, note };
  };

  const createUser = wrap(async function createUser(req, res) {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const username = String(b.username ?? '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(username)) throw new HttpError(400, 'enter the directory user ID (letters, numbers, dot, dash, underscore)');
    const role = String(b.role ?? 'viewer') as UserRole;
    if (!ROLES.includes(role)) throw new HttpError(400, 'choose Reader, Editor or Administrator');
    const { email, name, note } = userBody(b);
    try {
      const u = await ctx.users.add({ username, email, name, role, note }, req.actor!.id, clock.now());
      await auditReq(req, 'user.add', username, { role });
      res.status(201).json(publicUser(u));
    } catch (e) {
      throw new HttpError(409, (e as Error).message);
    }
  });

  const updateUser = wrap(async function updateUser(req, res) {
    const username = String(req.params.username).toLowerCase();
    const b = (req.body ?? {}) as Record<string, unknown>;
    const self = username === req.actor!.id.toLowerCase();
    const patch: Parameters<typeof ctx.users.update>[1] = userBody(b);
    if (b.roleOverride !== undefined) {
      if (b.roleOverride !== null && !ROLES.includes(b.roleOverride as UserRole)) throw new HttpError(400, 'choose Reader, Editor or Administrator');
      if (self && b.roleOverride !== 'admin') throw new HttpError(400, 'you cannot lower your own access; ask another administrator');
      patch.roleOverride = b.roleOverride as UserRole | null;
    }
    if (b.disabled !== undefined) {
      if (self && b.disabled) throw new HttpError(400, 'you cannot turn off your own access');
      patch.disabled = !!b.disabled;
    }
    const before = await ctx.users.byUsername(username);
    if (!before) throw new HttpError(404, 'unknown user');
    const u = await ctx.users.update(username, patch);
    if (patch.disabled || (patch.roleOverride !== undefined && patch.roleOverride !== before.role_override)) await ctx.users.endAll(u.id, 'access changed', clock.now());
    await auditReq(req, 'user.update', username, { roleOverride: patch.roleOverride, disabled: patch.disabled, email: patch.email === undefined ? undefined : 'changed' });
    res.json(publicUser(u));
  });

  const deleteUser = wrap(async function deleteUser(req, res) {
    const username = String(req.params.username).toLowerCase();
    if (username === req.actor!.id.toLowerCase()) throw new HttpError(400, 'you cannot remove yourself');
    try {
      await ctx.users.remove(username, clock.now());
    } catch {
      throw new HttpError(404, 'unknown user');
    }
    await auditReq(req, 'user.remove', username, {});
    res.json({ ok: true });
  });

  const signOutUser = wrap(async function signOutUser(req, res) {
    const u = await ctx.users.byUsername(String(req.params.username));
    if (!u) throw new HttpError(404, 'unknown user');
    const n = await ctx.users.endAll(u.id, `signed out by ${req.actor!.id}`, clock.now());
    await auditReq(req, 'user.sign_out', u.username, { sessions: n });
    res.json({ ended: n });
  });

  // ------------------------------------------------------------------ email delivery
  const mailSettings = wrap(async function mailSettings(_req, res) {
    res.json(await ctx.mail.settings.status(ctx.worker.transportNames()));
  });

  const previewMail = wrap(async function previewMail(req, res) {
    const event = String(req.body?.event);
    if (!editableEvents.includes(event)) throw new HttpError(422,'Choose an incident event.');
    try {
      res.json(previewAlert(event as NotifyEvent,validateText(req.body?.templates),clock.now(),settings.publicUrl,settings.timeZone));
    } catch (e) {
      if (e instanceof MailSettingsError) throw new HttpError(422,e.message);
      throw e;
    }
  });

  const updateMail = wrap(async function updateMail(req, res) {
    const b = (req.body ?? {}) as { config?: unknown; ifVersion?: unknown };
    try {
      const saved = await ctx.mail.settings.save(b.config, typeof b.ifVersion === 'number' ? b.ifVersion : undefined, req.actor!.id, clock.now());
      const problems = await ctx.mail.apply();
      await auditReq(req, 'mail.settings.update', 'mail', { transports: saved.config.transports.join(','), dryRun: saved.config.dryRun, from: saved.config.fromAddress, smtpHost: saved.config.smtp.host, apiUrl: saved.config.api.url, version: saved.version });
      res.json({ ...(await ctx.mail.settings.status(ctx.worker.transportNames())), applied: problems });
    } catch (e) {
      if (e instanceof MailSettingsError) throw new HttpError(e.message === 'conflict' ? 409 : 422, e.message === 'conflict' ? 'someone else changed the email settings; reload and try again' : e.message);
      throw e;
    }
  });

  const resetMail = wrap(async function resetMail(req, res) {
    await ctx.mail.settings.reset();
    await ctx.mail.apply();
    await auditReq(req, 'mail.settings.reset', 'mail', {});
    res.json(await ctx.mail.settings.status(ctx.worker.transportNames()));
  });

  const testLimiter = new Map<string, number[]>();
  const limited = (id: string) => {
    const now = clock.now();
    const recent = (testLimiter.get(id) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= 5) throw new HttpError(429, 'at most 5 email tests per minute');
    testLimiter.set(id, [...recent, now]);
  };

  /** Checks each way of sending without sending a message: SMTP handshake, or a GET to the mail service. */
  const verifyMail = wrap(async function verifyMail(req, res) {
    limited(req.actor!.id);
    const { config } = await ctx.mail.settings.load();
    const built = ctx.mail.settings.build(config, { db, catalog: ctx.catalog(), now: () => clock.now(), ca: ctx.probe.ca });
    const results: { transport: string; ok: boolean; message: string }[] = built.errors.map((e) => ({ transport: e.split(':')[0], ok: false, message: e }));
    for (const t of built.transports) {
      const v = (t as Transport & { verify?: () => Promise<string> }).verify;
      if (!v) {
        results.push({ transport: t.name, ok: true, message: t.name === 'capture' ? 'messages are kept on this computer (local demo)' : 'nothing to check' });
        continue;
      }
      try {
        results.push({ transport: t.name, ok: true, message: await v.call(t) });
      } catch (e) {
        results.push({ transport: t.name, ok: false, message: sanitizeText((e as Error).message || (e as { code?: string }).code || 'failed', 300) });
      }
    }
    await auditReq(req, 'mail.verify', 'mail', { ok: results.every((r) => r.ok) });
    res.json({ results });
  });

  /** Sends one test message through the configured ways of sending, in order, and reports what each answered. */
  const testMail = wrap(async function testMail(req, res) {
    limited(req.actor!.id);
    const raw = (req.body as { to?: unknown })?.to;
    const to = [...new Set((Array.isArray(raw) ? raw : String(raw ?? '').split(/[;,\s]+/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
    if (!to.length || to.length > 5) throw new HttpError(400, 'enter one to five addresses');
    const bad = to.find((a) => !EMAIL_RE.test(a));
    if (bad) throw new HttpError(400, `"${bad}" is not a valid email address`);
    const { config } = await ctx.mail.settings.load();
    const built = ctx.mail.settings.build(config, { db, catalog: ctx.catalog(), now: () => clock.now(), ca: ctx.probe.ca });
    const env = ctx.catalog().environment.toUpperCase();
    const text = [
      `This is a test message from Orion Pulse (${env}), sent by ${req.actor!.id} from Settings → Email.`,
      '',
      'If you can read this, alert emails can reach this address.',
      `Sent:       ${zonedText(clock.now(), settings.timeZone)} (${new Date(clock.now()).toISOString()})`,
      ...(settings.publicUrl ? [`Dashboard:  ${settings.publicUrl}`] : []),
    ].join('\n');
    const attempts: { transport: string; accepted: boolean; detail: string }[] = [];
    for (const t of built.transports) {
      const r = await t.send({ jobId: `test-${clock.now().toString(36)}`, from: config.fromAddress, fromHeader: fromHeader(config), to, subject: `[${env}] Orion Pulse test message`, text });
      attempts.push({ transport: t.name, accepted: r.accepted, detail: r.detail });
      if (r.accepted) break;
    }
    if (!built.transports.length) attempts.push({ transport: 'none', accepted: false, detail: built.errors.join('; ') || 'no way of sending is configured' });
    await auditReq(req, 'mail.test', 'mail', { recipients: to.length, accepted: attempts.some((a) => a.accepted) });
    res.json({ accepted: attempts.some((a) => a.accepted), attempts });
  });

  return { listUsers, createUser, updateUser, deleteUser, signOutUser, mailSettings, previewMail, updateMail, resetMail, verifyMail, testMail };
}
