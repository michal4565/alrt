import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, post, session, usePoll, type Me } from './services/api';
import { SignIn } from './pages/SignIn';
import type { SessionInfo } from './types';
import type { Summary } from './types';
import { TipLayer, ToastProvider, useActivity, useRoute } from './components';
import { Overview } from './pages/Overview';
import { MonitorDetail, MonitorList } from './pages/Monitors';
import { MonitorEditor } from './pages/MonitorForm';
import { IncidentDetail, IncidentList } from './pages/Incidents';
import { Alerting } from './pages/Alerting';
import { Reports } from './pages/Reports';
import { Demo, Settings } from './pages/Settings';

import { Sidebar, Topbar } from './layout/Navigation';
import { Operations } from './pages/Operations';

const TITLES: Record<string, string> = { '': 'Overview', operations: 'Operations', monitors: 'Monitors', incidents: 'Incidents', reports: 'Reports', alerting: 'Alerting', settings: 'Settings', demo: 'Demo controls' };

/** Decides between the sign-in page and the console. */
export function App() {
  const [info, setInfo] = useState<SessionInfo | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const check = useCallback(async () => {
    try {
      setInfo(await api<SessionInfo>('/auth/session'));
      setFailed(null);
    } catch (e) {
      setFailed(e instanceof Error ? e.message : 'Pulse is unreachable');
    }
  }, []);
  useEffect(() => {
    void check();
    session.onExpired = () => void check();
    return () => {
      session.onExpired = null;
    };
  }, [check]);
  if (!info)
    return failed ? (
      <div className="alert down" role="alert" style={{ margin: 24 }}>
        <strong>Pulse is not answering.</strong> {failed}. <button className="link-btn" onClick={() => void check()}>Try again</button>
      </div>
    ) : null;
  if (info.signInRequired && !info.authenticated) return <SignIn info={info} onDone={check} />;
  return (
    <Console
      key={info.user?.id ?? 'local'}
      signOut={
        info.signInRequired
          ? async () => {
              await post('/auth/logout').catch(() => undefined);
              await check();
            }
          : undefined
      }
    />
  );
}

function Console({ signOut }: { signOut?: () => void }) {
  const route = useRoute();
  const me = usePoll<Me>('/me', 60_000).data;
  const { data: summary, reload, error } = usePoll<Summary>('/summary', 10_000);
  const section = route[0] ?? '';
  useActivity(route, !!me);

  useEffect(() => {
    const open = summary?.activeIncidents.length ?? 0;
    document.title = `${open ? `(${open}) ` : ''}${TITLES[section] ?? 'Orion Pulse'} · Orion Pulse${summary ? ` · ${summary.environment.toUpperCase()}` : ''}`;
  }, [summary, section]);

  let page: ReactNode;
  const crumbs: ReactNode[] = [<a href="#/">Orion Pulse</a>];
  const monitorsLink = <a href="#/monitors">Monitors</a>;
  if (section === 'monitors' && route[1] === 'new') {
    page = <MonitorEditor key="new" me={me} />;
    crumbs.push(monitorsLink, 'New monitor');
  } else if (section === 'monitors' && route[1] === 'clone' && route[2]) {
    page = <MonitorEditor key={`clone-${route[2]}`} me={me} cloneOf={route[2]} />;
    crumbs.push(monitorsLink, 'Duplicate monitor');
  } else if (section === 'monitors' && route[1] && route[2] === 'edit') {
    page = <MonitorEditor key={`edit-${route[1]}`} me={me} id={route[1]} />;
    crumbs.push(monitorsLink, <a href={`#/monitors/${encodeURIComponent(route[1])}`}>{route[1]}</a>, 'Edit');
  } else if (section === 'monitors' && route[1]) {
    page = <MonitorDetail key={route[1]} id={route[1]} me={me} />;
    crumbs.push(monitorsLink, route[1]);
  } else if (section === 'monitors') {
    page = <MonitorList me={me} />;
    crumbs.push('Monitors');
  } else if (section === 'incidents' && route[1]) {
    page = <IncidentDetail key={route[1]} id={route[1]} me={me} />;
    crumbs.push(<a href="#/incidents">Incidents</a>, route[1]);
  } else if (section === 'incidents') {
    page = <IncidentList />;
    crumbs.push('Incidents');
  } else if (section === 'reports') {
    page = <Reports me={me} />;
    crumbs.push('Reports');
  } else if (section === 'alerting') {
    page = <Alerting me={me} tab={route[1]} />;
    crumbs.push('Alerting');
  } else if (section === 'settings') {
    page = <Settings me={me} tab={route[1]} />;
    crumbs.push('Settings');
  } else if (section === 'demo') {
    page = <Demo me={me} />;
    crumbs.push('Demo controls');
  } else if (section === 'operations') {
    page = <Operations summary={summary} reload={reload} error={error?.message} me={me} />;
    crumbs.push('Operations');
  } else {
    page = <Overview summary={summary} reload={reload} error={error?.message} />;
    crumbs.push('Overview');
  }

  return (
    <ToastProvider>
      <TipLayer />
      <a className="sr-only" href="#main">
        Skip to content
      </a>
      <div className="app">
        <Sidebar me={me} summary={summary} section={section} signOut={signOut} />
        <div className="main">
          <Topbar summary={summary} crumbs={crumbs} />
          <main className="page" id="main">
            {page}
          </main>
        </div>
      </div>
    </ToastProvider>
  );
}
