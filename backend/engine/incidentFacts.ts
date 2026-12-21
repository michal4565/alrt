import type { Db } from '../db/db.js';
import type { IncidentRow } from './incidents.js';

export function guidance(reason: string | null, status?: number | null): string {
  switch (reason) {
    case 'AUTHENTICATION': case 'AUTHORIZATION': return 'Check the monitoring account, token expiry and required permissions. Confirm access before declaring a service outage.';
    case 'DNS': return 'Check the configured hostname and DNS resolution from the monitoring namespace.';
    case 'TLS': return 'Check certificate expiry, hostname and trust chain against the configured CA bundle.';
    case 'TIMEOUT': case 'SLOW': return 'Compare latency with the normal baseline. Check upstream saturation, recent releases and network delays.';
    case 'CONNECTION': return 'Check the service port, ready endpoints, route and network policy from the monitoring namespace.';
    case 'THROTTLED': return 'Review provider quotas and Retry-After. Check for overlapping monitors before increasing request frequency.';
    case 'PARSE': case 'ASSERTION': case 'CONTENT_TYPE': case 'GRAPHQL_ERRORS':
      return 'Compare the observed response with the API contract, expected fields and test fixture. Review recent schema changes.';
    case 'REDIRECT': return 'Confirm the final HTTPS endpoint with the service owner. Pulse does not follow redirects.';
    default:
      if (status && status >= 500) return 'Check upstream health, ready pods and recent deployments. Match the failure time to gateway and application logs.';
      if (status && status >= 400) return 'Verify the method, endpoint, parameters and payload against the service contract.';
      return 'Compare the latest failed check with the last success and review the service runbook with its owner.';
  }
}

export async function incidentFacts(db: Db, incident: IncidentRow, now: number) {
  const range = [incident.check_id, incident.first_failure_at, incident.resolved_at ?? now];
  const counts = await db.get<{ retries:number; checks:number; earliest:number }>(
    `SELECT SUM(GREATEST(attempts - 1,0)) AS retries, COUNT(*) AS checks, MIN(scheduled_at) AS earliest
     FROM check_results WHERE check_id = ? AND scheduled_at >= ? AND scheduled_at <= ?
     AND kind = 'scheduled' AND in_maintenance = 0`, range);
  const latest = await db.get<{http_status:number|null; correlation_id:string; scheduled_at:number; attempts:number}>(
    `SELECT http_status, correlation_id, scheduled_at, attempts FROM check_results
     WHERE check_id = ? AND scheduled_at >= ? AND scheduled_at <= ? AND kind = 'scheduled'
     AND in_maintenance = 0 AND outcome IN ('fail','slow') AND reason_code = ?
     ORDER BY scheduled_at DESC LIMIT 1`, [...range,incident.reason_code]);
  const event = await db.get<{at:number}>("SELECT at FROM incident_events WHERE incident_id = ? AND type = 'opened' ORDER BY at LIMIT 1", [incident.id]);
  return {
    checks: Number(counts?.checks ?? 0), retries: Number(counts?.retries ?? 0),
    partial: Number(counts?.earliest) !== Number(incident.first_failure_at),
    reportedAt: event ? new Date(Number(event.at)).toISOString() : null,
    status: latest?.http_status ?? null, correlation: latest?.correlation_id ?? null,
    suggestion: guidance(incident.reason_code, latest?.http_status),
  };
}
