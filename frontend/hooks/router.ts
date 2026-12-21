import { useEffect, useState } from 'react';

export function useRoute(): string[] {
  const read = () => (window.location.hash.replace(/^#\/?/, '').split('?')[0] || '').split('/').filter(Boolean).map(decodeURIComponent);
  const [parts, setParts] = useState(read);
  useEffect(() => {
    const on = () => {
      setParts(read());
      window.scrollTo({ top: 0 });
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return parts;
}

export function useQuery(): URLSearchParams {
  const read = () => new URLSearchParams(window.location.hash.split('?')[1] ?? '');
  const [q, setQ] = useState(read);
  useEffect(() => {
    const on = () => setQ(read());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return q;
}

export const go = (path: string) => {
  window.location.hash = path.startsWith('#') ? path : `#${path}`;
};

/**
 * Tells the server which page (and which API or incident) the person is looking at, and when the
 * tab is hidden, so reports can show where time was spent. Sends nothing else.
 */
export function useActivity(route: string[], enabled: boolean): void {
  const [section, id, sub] = route;
  useEffect(() => {
    if (!enabled) return;
    const body = (): Record<string, unknown> => {
      if (section === 'monitors' && id && id !== 'new' && id !== 'clone') return { page: sub === 'edit' ? 'monitor-edit' : 'monitor', targetKind: 'monitor', target: id };
      if (section === 'monitors' && id === 'new') return { page: 'monitor-new' };
      if (section === 'incidents' && id) return { page: 'incident', targetKind: 'incident', target: id };
      return { page: section || 'overview' };
    };
    const send = (b: Record<string, unknown>) =>
      void fetch('/api/v1/activity', { method: 'POST', credentials: 'same-origin', keepalive: true, headers: { 'content-type': 'application/json', 'x-pulse-request': '1' }, body: JSON.stringify(b) }).catch(() => undefined);
    if (document.visibilityState === 'visible') send(body());
    const onVis = () => send(document.visibilityState === 'visible' ? body() : { away: true });
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [section, id, sub, enabled]);
}
