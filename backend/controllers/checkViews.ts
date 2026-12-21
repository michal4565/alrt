import type { IncidentRow, StateRow } from '../engine/incidents.js';
import { displayStatus } from '../engine/state.js';
import { activeSuppressions, suppressionFor } from '../engine/support.js';
import { publicCheck, type ApiContext } from '../http/shared.js';

export function createCheckViews(ctx: ApiContext) {
  const { db } = ctx;
  async function checkViews(now: number) {
    const cat = ctx.catalog();
    const states = new Map((await db.all<StateRow>('SELECT * FROM check_state')).map((s) => [s.check_id, s]));
    const open = new Map((await db.all<IncidentRow>("SELECT * FROM incidents WHERE state = 'open'")).map((i) => [i.check_id, i]));
    const sups = await activeSuppressions(db, now);
    return cat.checks.map((c) => {
      const st = states.get(c.id);
      const inc = open.get(c.id);
      const sup = suppressionFor(sups, c);
      const I = c.policy.intervalMs;
      const ref = st?.last_result_at ?? st?.first_seen_at ?? null;
      const stale = c.enabled && !c.configError && ref != null && now - ref > 2 * I;
      return {
        ...publicCheck(c, cat),
        status: displayStatus({
          enabled: c.enabled,
          configError: c.configError,
          openKind: (inc?.kind as 'down' | 'degraded') ?? null,
          lastOutcome: st?.last_outcome ?? null,
          failures: st?.consecutive_failures ?? 0,
          slow: st?.consecutive_slow ?? 0,
          inMaintenance: sup.maintenance,
        }),
        stale,
        silenced: !sup.notify,
        lastResultAt: st?.last_result_at ? new Date(st.last_result_at).toISOString() : null,
        lastOutcome: st?.last_outcome ?? null,
        lastReason: st?.last_reason ?? null,
        lastSuccessAt: st?.last_success_at ? new Date(st.last_success_at).toISOString() : null,
        consecutiveFailures: st?.consecutive_failures ?? 0,
        consecutiveSlow: st?.consecutive_slow ?? 0,
        consecutiveOk: st?.consecutive_ok ?? 0,
        nextDueAt: st?.next_due_at ? new Date(st.next_due_at).toISOString() : null,
        openIncidentId: inc?.id ?? null,
        openIncidentAcknowledged: !!inc?.acknowledged_at,
      };
    });
  }

  return checkViews;
}
