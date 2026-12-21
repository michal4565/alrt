import type { ResolvedPolicy } from '../config/catalog.js';
import type { Outcome } from '../probe/probe.js';

/**
 * Pure incident state machine for one check. No I/O, no clock: everything it needs is passed in,
 * which is what makes the acceptance timeline deterministic and restart-safe (counters are persisted).
 */
export interface Counters {
  failures: number;
  slow: number;
  ok: number;
  streakStartedAt: number | null;
}

export type OpenKind = 'down' | 'degraded' | null;
export type Transition = 'none' | 'open-down' | 'open-degraded' | 'upgrade' | 'resolve';

export function evaluate(c: Counters, outcome: Outcome, policy: ResolvedPolicy, at: number, open: OpenKind): { counters: Counters; transition: Transition } {
  switch (outcome) {
    case 'fail': {
      const next = { failures: c.failures + 1, slow: 0, ok: 0, streakStartedAt: c.failures === 0 ? at : (c.streakStartedAt ?? at) };
      if (next.failures >= policy.failuresToOpen) {
        if (open === null) return { counters: next, transition: 'open-down' };
        if (open === 'degraded') return { counters: next, transition: 'upgrade' };
      }
      return { counters: next, transition: 'none' };
    }
    case 'slow': {
      // A slow but valid response clears the failure streak and resets recovery progress.
      const next = { failures: 0, slow: c.slow + 1, ok: 0, streakStartedAt: c.slow === 0 ? at : (c.streakStartedAt ?? at) };
      if (next.slow >= policy.slowToDegrade && open === null) return { counters: next, transition: 'open-degraded' };
      return { counters: next, transition: 'none' };
    }
    case 'ok': {
      const next = { failures: 0, slow: 0, ok: c.ok + 1, streakStartedAt: null };
      if (open !== null && next.ok >= policy.successesToResolve) return { counters: next, transition: 'resolve' };
      return { counters: next, transition: 'none' };
    }
    case 'error':
    default:
      // Pulse could not verify the dependency (missing secret, config). No evidence either way:
      // keep the failure streak, but recovery progress needs consecutive *verified* successes.
      return { counters: { ...c, ok: 0 }, transition: 'none' };
  }
}

export type DisplayStatus = 'healthy' | 'degraded' | 'down' | 'pending' | 'unknown' | 'disabled' | 'maintenance' | 'config_error';

export function displayStatus(input: {
  enabled: boolean;
  configError?: string;
  openKind: OpenKind;
  lastOutcome: string | null;
  failures: number;
  slow: number;
  inMaintenance: boolean;
}): DisplayStatus {
  if (!input.enabled) return 'disabled';
  if (input.configError) return 'config_error';
  if (input.inMaintenance) return 'maintenance';
  if (input.openKind) return input.openKind;
  if (!input.lastOutcome) return 'unknown';
  if (input.failures > 0 || input.slow > 0) return 'pending';
  if (input.lastOutcome === 'error') return 'unknown';
  return 'healthy';
}
