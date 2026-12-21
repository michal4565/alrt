import { clockTime, localStamp, viewerZone, zoneClock } from '../format';
import { HELP } from '../components/Tips';
import { useEffect, useState, type ReactNode } from 'react';
import { Activity, BarChart3, BellRing, ChevronRight, FlaskConical, LayoutDashboard, LogOut, Monitor as MonitorIcon, Moon, Settings as SettingsIcon, Siren, Sun, SunMoon, WifiOff } from 'lucide-react';
import { ROLE_NAME, useConnection, type Me } from '../services/api';
import { useTheme, type ThemePref } from '../hooks/theme';
import type { Summary } from '../types';
import { Segmented } from '../components';

type NavItem = { href: string; label: string; tip: string; icon: ReactNode; match: string; show?: (me: Me | null) => boolean; count?: (s: Summary | null) => number };

const NAV: { label: string; items: NavItem[] }[] = [
  {
    label: 'Monitor',
    items: [
      { href: '#/', label: 'Overview', tip: 'Health of every API at a glance: what needs attention, response times and availability.', icon: <LayoutDashboard size={17} />, match: '' },
      { href: '#/operations', label: 'Operations', tip: 'Live operations dashboard: 3D API map, active alerts, traffic, error rate and response time.', icon: <Activity size={17} />, match: 'operations' },
      { href: '#/monitors', label: 'Monitors', tip: 'Every monitored API: add, edit, pause and run checks, and see each check result.', icon: <MonitorIcon size={17} />, match: 'monitors' },
      { href: '#/incidents', label: 'Incidents', tip: 'Open and past incidents: who was emailed, who acknowledged, and how each was resolved.', icon: <Siren size={17} />, match: 'incidents', count: (s) => s?.activeIncidents.length ?? 0 },
      { href: '#/reports', label: 'Reports', tip: 'Availability, incidents and downtime by day, API and importance, in your time zone.', icon: <BarChart3 size={17} />, match: 'reports' },
    ],
  },
  {
    label: 'Configure',
    items: [
      { href: '#/alerting', label: 'Alerting', tip: 'Who is emailed for what: contact points, routing rules and maintenance windows.', icon: <BellRing size={17} />, match: 'alerting' },
      { href: '#/settings', label: 'Settings', tip: 'Users and roles, email delivery, authentication profiles and configuration history.', icon: <SettingsIcon size={17} />, match: 'settings' },
      { href: '#/demo', label: 'Demo controls', tip: 'Local demo only: make the sample APIs fail or slow down to see alerting work.', icon: <FlaskConical size={17} />, match: 'demo', show: (me) => !!me?.demoControls },
    ],
  },
];

function ThemeSwitch({ pref, setPref }: { pref: ThemePref; setPref: (p: ThemePref) => void }) {
  return (
    <Segmented
      label="Colour theme"
      full
      value={pref}
      onChange={setPref}
      items={[
        { id: 'light', label: <><Sun size={14} /> Light</>, title: 'Light theme' },
        { id: 'dark', label: <><Moon size={14} /> Dark</>, title: 'Dark theme' },
        { id: 'system', label: <><SunMoon size={14} /> Auto</>, title: 'Follow the operating system setting' },
      ]}
    />
  );
}

export function Sidebar({ me, summary, section, signOut }: { me: Me | null; summary: Summary | null; section: string; signOut?: () => void }) {
  const { pref, setPref } = useTheme();
  const display = me?.name || me?.actor || '';
  const initials = display
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0])
    .join('')
    .toUpperCase();
  return (
    <nav className="sidebar" aria-label="Main">
      <div className="brand">
        <div className="brand-mark" aria-hidden>
          <Activity size={17} strokeWidth={2.4} />
        </div>
        <div>
          <div className="brand-name">Orion Pulse</div>
          <div className="brand-sub">API monitoring and alerting</div>
        </div>
      </div>
      {NAV.map((g) => (
        <div key={g.label} className="stack-sm" style={{ gap: 2 }}>
          <div className="nav-label">{g.label}</div>
          {g.items
            .filter((i) => !i.show || i.show(me))
            .map((i) => {
              const n = i.count?.(summary) ?? 0;
              return (
                <a key={i.href} href={i.href} className="nav-item" data-tip={i.tip} aria-current={section === i.match ? 'page' : undefined}>
                  {i.icon}
                  {i.label}
                  {n > 0 && <span className="nav-count" aria-label={`${n} open`}>{n}</span>}
                </a>
              );
            })}
        </div>
      ))}
      <div className="sidebar-foot">
        <ThemeSwitch pref={pref} setPref={setPref} />
        {me && (
          <div className="user-chip">
            <div className="avatar" aria-hidden>
              {initials || '?'}
            </div>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="truncate strong small" title={me.email ?? me.actor}>
                {display}
              </div>
              <span className={`role-tag ${me.role}`}>{ROLE_NAME[me.role] ?? me.role}</span>
            </div>
            {signOut && (
              <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={signOut} aria-label="Sign out" title="Sign out">
                <LogOut size={15} />
              </button>
            )}
          </div>
        )}
      </div>
    </nav>
  );
}

export function Topbar({ summary, crumbs }: { summary: Summary | null; crumbs: ReactNode[] }) {
  const conn = useConnection();
  const [, tick] = useState(0);
  useEffect(() => {
    // Minute resolution: realign to the next minute boundary so the clock never lags.
    let t = 0;
    const next = () => { t = window.setTimeout(() => { tick((x) => x + 1); next(); }, 60_000 - (Date.now() % 60_000) + 50); };
    next();
    return () => clearTimeout(t);
  }, []);
  const prod = summary?.environment && !['local', 'dev', 'sandbox'].includes(summary.environment);
  return (
    <>
      <header className="topbar">
        <div className="crumbs">
          {crumbs.map((c, i) => (
            <span key={i} className="row" style={{ gap: 6, minWidth: 0 }}>
              {i > 0 && <ChevronRight size={14} />}
              <span className={i === crumbs.length - 1 ? 'here truncate' : ''}>{c}</span>
            </span>
          ))}
        </div>
        <div className="spacer" />
        <span
          className="small muted hide-md nowrap clock"
          data-tip={`Your time: ${localStamp(Date.now())} (${viewerZone}). Every chart, table and timestamp on screen uses this zone, taken from this device.` +
            (summary?.timeZone && summary.timeZone !== viewerZone ? `\nServer time: ${zoneClock(Date.now(), summary.timeZone)} (${summary.timeZone}). Alert emails and the daily digest use the server zone and also show UTC.` : '')}
        >
          {clockTime(Date.now())} {localStamp(Date.now()).slice(20)}
        </span>
        {summary && (
          <span className="small muted row live" data-tip={(summary.scheduler.heartbeatAt ? `Last scheduler heartbeat ${localStamp(summary.scheduler.heartbeatAt)}.\n` : 'No scheduler heartbeat yet.\n') + HELP.heartbeat}>
            <span className={`dot ${summary.scheduler.healthy ? 'ok' : 'down'}`} />
            {conn.failingSince ? 'Reconnecting' : summary.scheduler.healthy ? 'Live' : 'Scheduler stalled'}
          </span>
        )}
        {summary && <span className={`env-badge ${prod ? 'prod' : ''}`} data-tip={HELP.environment}>{summary.environment.toUpperCase()}</span>}
      </header>
      {conn.failingSince && (
        <div className="conn-banner" role="alert">
          <WifiOff size={16} />
          <span>
            <strong>Lost contact with Pulse</strong> since {localStamp(conn.failingSince.getTime())}. The data shown may be out of date; retrying automatically.
          </span>
        </div>
      )}
    </>
  );
}
