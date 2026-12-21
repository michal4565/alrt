export const viewerZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const localFormat = new Intl.DateTimeFormat('en-CA', {
  year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',
  hourCycle:'h23',timeZoneName:'short',
});

export function localStamp(value: string | number | null | undefined): string {
  if (value == null || value === '') return '—';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  const p = Object.fromEntries(localFormat.formatToParts(date).map(part => [part.type,part.value]));
  return p.year+'-'+p.month+'-'+p.day+' '+p.hour+':'+p.minute+':'+p.second+' '+p.timeZoneName;
}
/** Same instant in another zone, e.g. the deployment's: "14:05 CST". */
export function zoneClock(value: string | number, zone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', { hour:'2-digit', minute:'2-digit', hourCycle:'h23', timeZone: zone, timeZoneName:'short' }).format(new Date(value));
  } catch {
    return '—';
  }
}
export const clockTime = (value: string | number | undefined, seconds = false) =>
  value == null ? '—' : localStamp(value).slice(11,seconds ? 19 : 16);

export function ago(iso: string | number | null | undefined, now = Date.now()): string {
  if (iso == null || iso === '') return '';
  const t = typeof iso === 'number' ? iso : Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const s = Math.round((now - t) / 1000);
  if (s < 0) return `in ${dur(-s * 1000)}`;
  if (s < 5) return 'just now';
  return `${dur(s * 1000)} ago`;
}

export function dur(ms: number | null | undefined): string {
  if (ms == null) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  let s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  return [d && `${d}d`, h && `${h}h`, m && `${m}m`, (s || !(d || h || m)) && `${s}s`].filter(Boolean).join(' ');
}

export function pct(v: number | null | undefined, digits = 2): string {
  return v == null ? 'N/A' : `${(v * 100).toFixed(digits)}%`;
}

export function interval(ms: number): string {
  return ms % 60000 === 0 ? `${ms / 60000}m` : `${ms / 1000}s`;
}
