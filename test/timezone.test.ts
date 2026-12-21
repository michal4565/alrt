import { describe, expect, it } from 'vitest';
import { loadSettings } from '../backend/config/settings.js';
import { bodyFor, digestFor, type IncidentView } from '../backend/notify/templates.js';
import { resolveTimeZone, zonedClock, zonedText } from '../backend/util/time.js';

// 2026-12-20 14:30 UTC = 08:30 CST (UTC-6). 2026-07-01 14:30 UTC = 09:30 CDT (UTC-5).
const WINTER = Date.UTC(2026, 11, 20, 14, 30);
const SUMMER = Date.UTC(2026, 6, 1, 14, 30);

describe('deployment time zone', () => {
  it('prefers PULSE_TIMEZONE, then TZ, and rejects unknown names', () => {
    expect(resolveTimeZone('America/Chicago', 'UTC')).toBe('America/Chicago');
    expect(resolveTimeZone(undefined, 'America/Chicago')).toBe('America/Chicago');
    expect(resolveTimeZone('', ':America/Chicago')).toBe('America/Chicago');
    expect(resolveTimeZone('Mars/Olympus')).toBeNull();
  });

  it('reads the local calendar day and hour, including daylight saving', () => {
    expect(zonedClock(WINTER, 'America/Chicago')).toEqual({ day: '2026-12-20', hour: 8 });
    expect(zonedClock(SUMMER, 'America/Chicago')).toEqual({ day: '2026-07-01', hour: 9 });
    // 03:00 UTC on the 21st is still the evening of the 20th in Texas.
    expect(zonedClock(Date.UTC(2026, 11, 21, 3), 'America/Chicago').day).toBe('2026-12-20');
    expect(zonedText(WINTER, 'America/Chicago')).toContain('CST');
    expect(zonedText(SUMMER, 'America/Chicago')).toContain('CDT');
  });

  it('settings: digest hour follows the deployment zone; the UTC setting still works', () => {
    const base = { PULSE_MODE: 'local' } as NodeJS.ProcessEnv;
    const s = loadSettings({ ...base, PULSE_TIMEZONE: 'America/Chicago', PULSE_DIGEST_HOUR: '7' });
    expect(s.timeZone).toBe('America/Chicago');
    expect(s.digest).toEqual({ hour: 7, zone: 'America/Chicago' });
    expect(loadSettings({ ...base, TZ: 'America/Chicago', PULSE_DIGEST_HOUR_UTC: '13' }).digest).toEqual({ hour: 13, zone: 'UTC' });
    expect(() => loadSettings({ ...base, PULSE_TIMEZONE: 'Central' })).toThrow(/time zone/);
  });

  it('alert emails show deployment local time followed by UTC', () => {
    const inc: IncidentView = {
      id: 'INC-1', kind: 'down', state: 'open', importance: 'high', environment: 'prod', cluster: 'c1', service: 'Payments', operation: 'Ready',
      first_failure_at: WINTER, opened_at: WINTER, last_failure_at: WINTER, last_success_before: null, resolved_at: null, acknowledged_at: null,
      acknowledged_by: null, reason_code: 'HTTP_STATUS', reason_class: 'availability', detail: 'HTTP 503', expected: '200', observed: '503', failed_checks: 3,
    };
    const body = bodyFor('open', inc, undefined, { now: WINTER, publicUrl: 'https://pulse', timeZone: 'America/Chicago', groups: ['ops'], owner: 'team' });
    expect(body).toMatch(/First affected slot:\s+Dec 20, 2026, 08:30:00 CST \(2026-12-20T14:30:00/);
    const utc = bodyFor('open', inc, undefined, { now: WINTER, publicUrl: 'https://pulse', groups: ['ops'], owner: 'team' });
    expect(utc).toMatch(/First affected slot:\s+2026-12-20T14:30:00/);
    expect(digestFor('ops', 'prod', [inc], WINTER, 'https://pulse', 'America/Chicago').body).toContain('08:30:00 CST');
  });
});
