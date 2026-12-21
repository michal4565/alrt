import { useState, type FormEvent } from 'react';
import { Activity, LogIn } from 'lucide-react';
import { ApiError, ROLE_NAME, post } from '../services/api';
import type { SessionInfo } from '../types';

/** Directory sign-in (user ID and password checked against LDAP / Active Directory). */
export function SignIn({ info, onDone }: { info: SessionInfo; onDone: () => Promise<void> }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!username.trim() || !password) {
      setError('Enter your user ID and password.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await post('/auth/login', { username: username.trim(), password });
      setPassword('');
      await onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Pulse is unreachable. Try again in a moment.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="signin">
      <div className="signin-art">
        <svg className="signin-grid" viewBox="0 0 600 600" preserveAspectRatio="xMidYMid slice" aria-hidden>
          <defs>
            <pattern id="dots" width="24" height="24" patternUnits="userSpaceOnUse">
              <circle cx="1" cy="1" r="1" fill="#2a2f37" />
            </pattern>
          </defs>
          <rect width="600" height="600" fill="url(#dots)" />
          <path d="M0 360 H170 L195 300 L222 410 L250 250 L276 380 L298 360 H600" fill="none" stroke="#4cc38a" strokeWidth="2" opacity="0.7" />
          <path d="M0 360 H170 L195 300 L222 410 L250 250 L276 380 L298 360 H600" fill="none" stroke="#4cc38a" strokeWidth="10" opacity="0.08" />
        </svg>
        <div className="row" style={{ gap: 10 }}>
          <div className="brand-mark" aria-hidden>
            <Activity size={17} strokeWidth={2.4} />
          </div>
          <strong>Orion Pulse</strong>
        </div>
        <h1>Know which API is failing before the people who depend on it do.</h1>
        <p>Internal and external API checks, ranked by importance, with the actual error each one returned and a record of who was told.</p>
      </div>
      <div className="signin-form">
        <form className="signin-card" onSubmit={submit} noValidate>
          <div>
            <h2>Sign in</h2>
            <p className="small muted">Use your directory user ID and password.</p>
          </div>
          {info.ldap && !info.ldap.ready && info.demoAccounts.length === 0 && (
            <div className="alert alert-warning" role="status">
              Directory sign-in is not fully configured: {info.ldap.missing.join('; ')}.
            </div>
          )}
          {error && (
            <div className="alert down" role="alert">
              {error}
            </div>
          )}
          <div className="field">
            <label className="field-label" htmlFor="si-user">
              User ID
            </label>
            <input id="si-user" className="input" autoComplete="username" autoFocus value={username} onChange={(e) => setUsername(e.target.value)} placeholder="e.g. jdoe or DOMAIN\jdoe" />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="si-pass">
              Password
            </label>
            <input id="si-pass" className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          <button type="submit" className="btn btn-primary" disabled={busy} style={{ justifyContent: 'center', height: 38 }}>
            <LogIn size={15} /> {busy ? 'Signing in…' : 'Sign in'}
          </button>
          <p className="xs muted">
            Sessions end after {info.idleMinutes} minutes without activity and after {info.sessionHours} hours in any case. Five wrong passwords pause sign-in for that user ID for 10 minutes.
          </p>
          {info.demoAccounts.length > 0 && (
            <div className="demo-accounts">
              <span className="xs muted">Local demo accounts (refused in production). Pick one to fill in the user ID; the passwords are in backend/mock/local.env.</span>
              {info.demoAccounts.map((d) => (
                <button key={d.id} type="button" onClick={() => setUsername(d.id)}>
                  <span className={`role-tag ${d.role}`}>{ROLE_NAME[d.role]}</span>
                  <span className="small">{d.name}</span>
                  <span className="mono xs muted" style={{ marginLeft: 'auto' }}>
                    {d.id}
                  </span>
                </button>
              ))}
            </div>
          )}
        </form>
      </div>
    </div>
  );
}
