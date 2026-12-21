import { useCallback, useEffect, useRef, useState } from 'react';

export interface Issue {
  severity: 'error' | 'warning';
  path: string;
  message: string;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public issues: Issue[] = [],
  ) {
    super(message);
  }
}

/** Called when the server says the session has ended, so the shell can show the sign-in page. */
export const session = { onExpired: null as null | (() => void) };

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/v1${path}`, {
    ...init,
    // x-pulse-request: a header a cross-site form cannot send; required for changes made with a session cookie.
    headers: { accept: 'application/json', 'x-pulse-request': '1', ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers },
    credentials: 'same-origin',
  });
  if (res.status === 401 && !path.startsWith('/auth/')) session.onExpired?.();
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    let issues: Issue[] = [];
    try {
      const j = (await res.json()) as { error?: string; issues?: Issue[] };
      msg = j.error ?? msg;
      issues = j.issues ?? [];
    } catch {
      /* non-JSON error */
    }
    throw new ApiError(res.status, msg, issues);
  }
  return (await res.json()) as T;
}

export const post = <T>(path: string, body: unknown = {}) => api<T>(path, { method: 'POST', body: JSON.stringify(body) });
export const put = <T>(path: string, body: unknown = {}) => api<T>(path, { method: 'PUT', body: JSON.stringify(body) });
export const del = <T>(path: string) => api<T>(path, { method: 'DELETE' });
export const patch = <T>(path: string, body: unknown = {}) => api<T>(path, { method: 'PATCH', body: JSON.stringify(body) });

/** Connection state shared by every poller: drives the "lost contact" banner. */
type Listener = () => void;
export const connection = {
  lastOk: null as Date | null,
  failingSince: null as Date | null,
  listeners: new Set<Listener>(),
  ok() {
    this.lastOk = new Date();
    if (this.failingSince) {
      this.failingSince = null;
      this.emit();
    } else this.emit();
  },
  fail() {
    if (!this.failingSince) {
      this.failingSince = new Date();
      this.emit();
    }
  },
  emit() {
    this.listeners.forEach((l) => l());
  },
};

export function useConnection() {
  const [, set] = useState(0);
  useEffect(() => {
    const l = () => set((x) => x + 1);
    connection.listeners.add(l);
    return () => void connection.listeners.delete(l);
  }, []);
  return connection;
}

/** Polls an API path. Keeps the last good data on failure so the screen never goes blank during an outage. */
export function usePoll<T>(path: string | null, intervalMs = 10_000) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!path) return;
    const my = ++seq.current;
    try {
      const d = await api<T>(path);
      if (my !== seq.current) return;
      setData(d);
      setError(null);
      connection.ok();
    } catch (e) {
      if (my !== seq.current) return;
      const err = e instanceof ApiError ? e : new ApiError(0, 'Pulse is unreachable');
      setError(err);
      if (err.status === 0 || err.status >= 500) connection.fail();
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, [path]);
  useEffect(() => {
    setLoading(true);
    void load();
    if (!intervalMs) return;
    const t = setInterval(() => document.visibilityState === 'visible' && void load(), intervalMs);
    return () => clearInterval(t);
  }, [load, intervalMs]);
  return { data, error, loading, reload: load };
}

export interface Me {
  actor: string;
  role: 'viewer' | 'operator' | 'admin';
  mode: 'local' | 'production';
  authMode?: 'local' | 'ldap' | 'proxy' | 'oidc';
  name?: string | null;
  email?: string | null;
  lastLoginAt?: string | null;
  demoControls: boolean;
}

export const ROLE_NAME: Record<string, string> = { viewer: 'Reader', operator: 'Editor', admin: 'Administrator' };

export const canOperate = (me: Me | null) => me?.role === 'operator' || me?.role === 'admin';
export const canAdmin = (me: Me | null) => me?.role === 'admin';

/** Human-readable error text, including validation issues returned by the server. */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    const errs = e.issues.filter((i) => i.severity === 'error');
    return errs.length ? `${e.message}: ${errs.map((i) => `${i.path} – ${i.message}`).join('; ')}` : e.message;
  }
  return e instanceof Error ? e.message : String(e);
}
