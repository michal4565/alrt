/** Time helpers. All persisted timestamps are UTC epoch milliseconds. */

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Parses "30s", "15m", "2h", "1d", "250ms" or a number of milliseconds. */
export function parseDuration(value: string | number): number {
  if (typeof value === 'number') return value;
  const m = /^(\d+)(ms|s|m|h|d)$/.exec(value.trim());
  if (!m) throw new Error(`invalid duration "${value}" (use e.g. 30s, 15m, 2h, 1d)`);
  return Number(m[1]) * UNITS[m[2]];
}

export function iso(ms: number | null | undefined): string | null {
  return ms == null ? null : new Date(Number(ms)).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function humanDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const parts: string[] = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (sec || parts.length === 0) parts.push(`${sec}s`);
  return parts.join(' ');
}

/**
 * The deployment's time zone, used for alert emails, the daily digest and the dashboard's
 * "server time". PULSE_TIMEZONE wins, then the container's TZ, then the system setting.
 * OpenShift containers run in UTC unless TZ is set, so set PULSE_TIMEZONE (e.g. America/Chicago).
 */
export function resolveTimeZone(...candidates: (string | undefined)[]): string | null {
  for (const c of [...candidates, Intl.DateTimeFormat().resolvedOptions().timeZone]) {
    const z = c?.trim().replace(/^:/, '');
    if (!z) continue;
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: z }).resolvedOptions().timeZone;
    } catch {
      return null;
    }
  }
  return 'UTC';
}

const zoneFormats = new Map<string, { parts: Intl.DateTimeFormat; text: Intl.DateTimeFormat }>();
function formatsFor(zone: string) {
  let f = zoneFormats.get(zone);
  if (!f) {
    f = {
      parts: new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }),
      text: new Intl.DateTimeFormat('en-US', { timeZone: zone, dateStyle: 'medium', timeStyle: 'long', hourCycle: 'h23' }),
    };
    zoneFormats.set(zone, f);
  }
  return f;
}

/** Calendar day (YYYY-MM-DD) and hour (0-23) of an instant in a time zone. */
export function zonedClock(ms: number, zone: string): { day: string; hour: number } {
  const p = Object.fromEntries(formatsFor(zone).parts.formatToParts(ms).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24 };
}

/** e.g. "Dec 20, 2026, 14:05:03 CST" in the given zone. */
export function zonedText(ms: number, zone: string): string {
  return formatsFor(zone).text.format(ms);
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function hourStart(ms: number): number {
  return Math.floor(ms / 3_600_000) * 3_600_000;
}
