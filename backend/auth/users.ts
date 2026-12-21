import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db/db.js';
import { newId } from '../engine/support.js';

export type UserRole = 'viewer' | 'operator' | 'admin';
export const ROLE_LABEL: Record<UserRole, string> = { viewer: 'Reader', operator: 'Editor', admin: 'Administrator' };

export interface UserRow {
  id: string;
  username: string;
  email: string | null;
  name: string | null;
  source: string;
  role: UserRole | null;
  role_override: UserRole | null;
  group_count: number;
  disabled: number;
  created_at: number;
  created_by: string | null;
  last_login_at: number | null;
  last_seen_at: number | null;
  login_count: number;
  note: string | null;
}

export interface SessionRow {
  id: string;
  token_hash: string;
  user_id: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  ended_at: number | null;
  end_reason: string | null;
  ip: string | null;
  user_agent: string | null;
  via: string;
}

export const effectiveRole = (u: Pick<UserRow, 'disabled' | 'role' | 'role_override'>): UserRole | null => (u.disabled ? null : (u.role_override ?? u.role));

const hash = (t: string) => createHash('sha256').update(t).digest('hex');

export function publicUser(u: UserRow) {
  return {
    id: u.id,
    username: u.username,
    email: u.email,
    name: u.name,
    source: u.source,
    role: effectiveRole(u),
    directoryRole: u.role,
    roleOverride: u.role_override,
    disabled: !!u.disabled,
    groupCount: u.group_count,
    createdAt: new Date(Number(u.created_at)).toISOString(),
    createdBy: u.created_by,
    lastLoginAt: u.last_login_at ? new Date(Number(u.last_login_at)).toISOString() : null,
    lastSeenAt: u.last_seen_at ? new Date(Number(u.last_seen_at)).toISOString() : null,
    loginCount: Number(u.login_count),
    note: u.note,
  };
}

/** People who can sign in, their role and their sessions. */
export class UserStore {
  constructor(
    private db: Db,
    private limits: { idleMs: number; absoluteMs: number },
  ) {}

  byUsername(username: string): Promise<UserRow | undefined> {
    return this.db.get<UserRow>('SELECT * FROM users WHERE username = ?', [username.toLowerCase()]);
  }

  list(): Promise<UserRow[]> {
    return this.db.all<UserRow>('SELECT * FROM users ORDER BY disabled, username');
  }

  /** Records a successful sign-in (or a first request through the proxy/OIDC) and returns the current row. */
  async seen(p: { username: string; email?: string | null; name?: string | null; source: string; role: UserRole | null; groupCount: number; login: boolean }, now: number): Promise<UserRow> {
    const username = p.username.toLowerCase();
    await this.db.run(
      `INSERT INTO users (id, username, email, name, source, role, group_count, created_at, created_by, last_login_at, last_seen_at, login_count)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (username) DO UPDATE SET email = COALESCE(EXCLUDED.email, users.email), name = COALESCE(EXCLUDED.name, users.name),
         source = EXCLUDED.source, role = EXCLUDED.role, group_count = EXCLUDED.group_count, last_seen_at = EXCLUDED.last_seen_at,
         last_login_at = CASE WHEN ? = 1 THEN EXCLUDED.last_login_at ELSE users.last_login_at END,
         login_count = users.login_count + ?`,
      [newId(), username, p.email || null, p.name || null, p.source, p.role, p.groupCount, now, 'sign-in', p.login ? now : null, now, p.login ? 1 : 0, p.login ? 1 : 0, p.login ? 1 : 0],
    );
    return (await this.byUsername(username))!;
  }

  /** Adds a person before their first sign-in, so an administrator can give them a role in advance. */
  async add(p: { username: string; email?: string | null; name?: string | null; role: UserRole; note?: string | null }, by: string, now: number): Promise<UserRow> {
    const username = p.username.toLowerCase();
    if (await this.byUsername(username)) throw new Error(`user ${username} already exists`);
    await this.db.run('INSERT INTO users (id, username, email, name, source, role, role_override, group_count, created_at, created_by, login_count, note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', [
      newId(),
      username,
      p.email || null,
      p.name || null,
      'added',
      null,
      p.role,
      0,
      now,
      by,
      0,
      p.note || null,
    ]);
    return (await this.byUsername(username))!;
  }

  async update(username: string, patch: { roleOverride?: UserRole | null; disabled?: boolean; email?: string | null; name?: string | null; note?: string | null }): Promise<UserRow> {
    const u = await this.byUsername(username);
    if (!u) throw new Error('unknown user');
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    if (patch.roleOverride !== undefined) (sets.push('role_override = ?'), vals.push(patch.roleOverride));
    if (patch.disabled !== undefined) (sets.push('disabled = ?'), vals.push(patch.disabled ? 1 : 0));
    if (patch.email !== undefined) (sets.push('email = ?'), vals.push(patch.email));
    if (patch.name !== undefined) (sets.push('name = ?'), vals.push(patch.name));
    if (patch.note !== undefined) (sets.push('note = ?'), vals.push(patch.note));
    if (sets.length) await this.db.run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, [...vals, u.id]);
    return (await this.byUsername(username))!;
  }

  async remove(username: string, now: number): Promise<void> {
    const u = await this.byUsername(username);
    if (!u) throw new Error('unknown user');
    await this.endAll(u.id, 'user removed', now);
    await this.db.run('DELETE FROM users WHERE id = ?', [u.id]);
  }

  // ---- sessions
  async createSession(user: UserRow, meta: { ip?: string; userAgent?: string; via: string }, now: number): Promise<{ token: string; session: SessionRow }> {
    const token = randomBytes(32).toString('base64url');
    const id = newId();
    await this.db.run('INSERT INTO sessions (id, token_hash, user_id, created_at, last_seen_at, expires_at, ip, user_agent, via) VALUES (?,?,?,?,?,?,?,?,?)', [
      id,
      hash(token),
      user.id,
      now,
      now,
      now + this.limits.absoluteMs,
      (meta.ip ?? '').slice(0, 64),
      (meta.userAgent ?? '').slice(0, 200),
      meta.via,
    ]);
    return { token, session: (await this.db.get<SessionRow>('SELECT * FROM sessions WHERE id = ?', [id]))! };
  }

  /** Returns the live session and user for a cookie token, ending it if idle or past its absolute lifetime. */
  async resolve(token: string, now: number): Promise<{ session: SessionRow; user: UserRow } | null> {
    if (!token || token.length > 100) return null;
    const s = await this.db.get<SessionRow>('SELECT * FROM sessions WHERE token_hash = ? AND ended_at IS NULL', [hash(token)]);
    if (!s) return null;
    if (now >= Number(s.expires_at)) {
      await this.end(s.id, 'expired', now);
      return null;
    }
    if (now - Number(s.last_seen_at) > this.limits.idleMs) {
      await this.end(s.id, 'idle', now);
      return null;
    }
    const user = await this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', [s.user_id]);
    if (!user || !effectiveRole(user)) {
      await this.end(s.id, user ? 'access removed' : 'user removed', now);
      return null;
    }
    if (now - Number(s.last_seen_at) > 30_000) {
      await this.db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', [now, s.id]);
      await this.db.run('UPDATE users SET last_seen_at = ? WHERE id = ?', [now, user.id]);
    }
    return { session: s, user };
  }

  async endByToken(token: string, reason: string, now: number): Promise<SessionRow | null> {
    const s = await this.db.get<SessionRow>('SELECT * FROM sessions WHERE token_hash = ? AND ended_at IS NULL', [hash(token)]);
    if (s) await this.end(s.id, reason, now);
    return s ?? null;
  }

  async end(id: string, reason: string, now: number): Promise<void> {
    await this.db.run('UPDATE sessions SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL', [now, reason, id]);
    await this.db.run('UPDATE user_activity SET ended_at = LEAST(?, at + 1800000) WHERE session_id = ? AND ended_at IS NULL', [now, id]);
  }

  async endAll(userId: string, reason: string, now: number): Promise<number> {
    await this.db.run('UPDATE user_activity SET ended_at = LEAST(?, at + 1800000) WHERE ended_at IS NULL AND session_id IN (SELECT id FROM sessions WHERE user_id = ? AND ended_at IS NULL)', [now, userId]);
    return this.db.run('UPDATE sessions SET ended_at = ?, end_reason = ? WHERE user_id = ? AND ended_at IS NULL', [now, reason, userId]);
  }

  activeSessions(now: number): Promise<(SessionRow & { username: string })[]> {
    return this.db.all('SELECT s.*, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.ended_at IS NULL AND s.expires_at > ? AND s.last_seen_at > ? ORDER BY s.last_seen_at DESC LIMIT 200', [now, now - this.limits.idleMs]);
  }
}
