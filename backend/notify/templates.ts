import type { incidentFacts } from '../engine/incidentFacts.js';
/** Local time in the deployment zone, followed by UTC so readers in other zones can compare. */
const stamp = (time: number | null, zone = 'UTC') => (time == null ? null : zone === 'UTC' ? `${iso(time)}` : `${zonedText(Number(time), zone)} (${iso(time)})`);
import type { ResolvedCheck } from '../config/catalog.js';
import { humanDuration, iso, zonedText } from '../util/time.js';

export type NotifyEvent = 'open' | 'reminder' | 'escalation' | 'upgrade' | 'resolved' | 'closed' | 'digest';

export interface IncidentView {
  id: string;
  kind: string;
  state: string;
  importance: string;
  environment: string;
  cluster: string;
  service: string;
  operation: string;
  first_failure_at: number;
  opened_at: number;
  last_failure_at: number | null;
  last_success_before: number | null;
  resolved_at: number | null;
  acknowledged_at: number | null;
  acknowledged_by: string | null;
  reason_code: string | null;
  reason_class: string | null;
  detail: string | null;
  expected: string | null;
  observed: string | null;
  failed_checks: number;
  resolved_by?: string | null;
  resolution?: string | null;
}

const TAG: Record<NotifyEvent, string> = {
  open: 'OPEN',
  reminder: 'REMINDER',
  escalation: 'ESCALATED',
  upgrade: 'UPGRADED',
  resolved: 'RESOLVED',
  closed: 'CLOSED',
  digest: 'DIGEST',
};

function line(label: string, value: string | null | undefined): string {
  return `${(label + ':').padEnd(22)}${value ?? '-'}`;
}

export function subjectFor(event: NotifyEvent, inc: IncidentView, combinedReminder = false): string {
  const what =
    event === 'resolved'
      ? 'recovered'
      : event === 'closed'
        ? 'incident closed'
        : inc.kind === 'degraded'
        ? 'degraded (slow responses)'
        : inc.reason_class === 'credential'
          ? 'credential/authorization failure'
          : 'failed';
  const tag = event === 'escalation' && combinedReminder ? 'ESCALATED][REMINDER' : TAG[event];
  return `[${inc.environment.toUpperCase()}][${inc.importance.toUpperCase()}][${tag}] ${inc.service} – ${inc.operation} ${what}`;
}

export function bodyFor(
  event: NotifyEvent,
  inc: IncidentView,
  check: ResolvedCheck | undefined,
  ctx: { now: number; publicUrl: string; timeZone?: string; groups: string[]; owner: string; facts?: Awaited<ReturnType<typeof incidentFacts>>; combinedReminder?: boolean },
): string {
  const confirmedImpact = check?.verifies === 'end-to-end';
  const consumers = check?.consumers.join(', ') ?? '-';
  const out: string[] = [];
  const at = (t: number | null) => stamp(t, ctx.timeZone);
  const header: Record<NotifyEvent, string> = {
    open: `Pulse opened incident ${inc.id}: ${inc.kind === 'degraded' ? 'responses are valid but repeatedly over the latency budget' : 'the check is failing'}.`,
    reminder: `Reminder: incident ${inc.id} is still open and has not been acknowledged.`,
    escalation: ctx.combinedReminder
      ? `Escalation and reminder: incident ${inc.id} is still open and unacknowledged after the escalation deadline.`
      : `Escalation: incident ${inc.id} is still open and unacknowledged after the escalation deadline.`,
    upgrade: `Incident ${inc.id} was upgraded from DEGRADED to DOWN: the check is now failing.`,
    resolved: `Incident ${inc.id} is resolved: consecutive valid, within-budget scheduled checks succeeded.`,
    closed: `Incident ${inc.id} was closed by ${inc.resolved_by ?? 'an operator'} without automatic recovery evidence.`,
    digest: '',
  };
  out.push(header[event], '');
  out.push(line('Incident', inc.id));
  out.push(line('State', event === 'resolved' ? 'RESOLVED' : event === 'closed' ? 'CLOSED' : `${inc.state.toUpperCase()} (${inc.kind})${inc.acknowledged_at ? `, acknowledged by ${inc.acknowledged_by}` : ''}`));
  out.push(line('Environment', inc.environment.toUpperCase()));
  out.push(line('Cluster', inc.cluster));
  out.push(line('Service / operation', `${inc.service} / ${inc.operation}`));
  out.push(line('Check', check ? `${check.id} (verifies: ${check.verifies}${check.verifies === 'health-endpoint' ? '; a healthy endpoint does not prove business operations work' : ''})` : '-'));
  out.push(line(confirmedImpact ? 'Affected workflows' : 'Potentially affected', confirmedImpact ? consumers : `${consumers} (not confirmed end-to-end)`));
  out.push(line('First affected slot', at(inc.first_failure_at)));
  out.push(line('Confirmation slot', at(inc.opened_at)));
  out.push(line('Last success before', at(inc.last_success_before) ?? 'none recorded'));
  const facts = ctx.facts;
  if (facts) {
    out.push(line('Incident recorded', facts.reportedAt ? at(Date.parse(facts.reportedAt)) : 'unavailable'));
    out.push(line('Message prepared', at(ctx.now)));
    if (inc.last_success_before != null) out.push(line('Since last success', humanDuration(ctx.now - inc.last_success_before)));
    out.push(line('Scheduled checks', String(facts.checks) + (facts.partial ? ' (retained records only)' : '')));
    out.push(line('Probe retries', String(facts.retries) + (facts.partial ? ' (retained records only)' : '')));
    if (facts.status) out.push(line('HTTP status',String(facts.status)));
    if (facts.correlation) out.push(line('Correlation ID',facts.correlation));
    if (event !== 'resolved' && event !== 'closed') {
      out.push(line('Failed checks',String(inc.failed_checks)));
      out.push(line('Suggested action',facts.suggestion));
    }
  }
  if (event === 'resolved') {
    out.push(line('Resolved', at(inc.resolved_at)));
    out.push(line('Outage duration', humanDuration((inc.resolved_at ?? ctx.now) - inc.first_failure_at)));
    out.push(line('Recovery evidence', `${check?.policy.successesToResolve ?? 2} consecutive scheduled checks valid and within ${check?.latencyBudgetMs ?? '?'}ms`));
    out.push(line('Failed checks', String(inc.failed_checks)));
  } else if (event === 'closed') {
    out.push(line('Closed', at(inc.resolved_at)));
    out.push(line('Closed by', inc.resolved_by));
    out.push(line('Reason for closing', inc.resolution));
    out.push(line('Failed checks', String(inc.failed_checks)));
  } else {
    out.push(line('Duration so far', humanDuration(ctx.now - inc.first_failure_at)));
  }
  out.push(line('Reason', inc.reason_code ? `${inc.reason_code} (${inc.reason_class}) – ${inc.detail}` : '-'));
  if (inc.reason_class === 'credential') out.push(line('Note', 'credential/authorization failure: the service responded; check the monitoring identity before assuming an outage'));
  out.push(line('Expected', inc.expected));
  out.push(line('Observed', inc.observed));
  out.push(line('Owner', ctx.owner));
  out.push(line('Notified groups', ctx.groups.join(', ')));
  if (ctx.publicUrl) out.push(line('Dashboard', `${ctx.publicUrl}/#/incidents/${inc.id}`));
  out.push(line('Runbook', check?.runbook ?? 'not configured'));
  if (event === 'closed')
    out.push(
      '',
      !check
        ? 'This monitor has been deleted; no further checks run and no further alerts are sent for it.'
        : !check.enabled
          ? 'Monitoring of this API is paused; no checks run and no alerts are sent until it is resumed.'
          : 'Monitoring continues. If the check is still failing, Pulse opens a new incident.',
    );
  else if (event !== 'resolved') out.push('', 'Acknowledge in the dashboard to stop reminders and escalation. Monitoring continues until recovery is confirmed.');
  else out.push('');
  out.push('Provider acceptance of this message is recorded by Pulse; it does not confirm inbox delivery.');
  return out.join('\n');
}

export function digestFor(target: string, environment: string, rows: IncidentView[], now: number, publicUrl: string, timeZone = 'UTC'): { subject: string; body: string } {
  const at = (t: number | null) => stamp(t, timeZone);
  const group = target.startsWith('owner:') ? `${target.slice(6)} (owner)` : target;
  const open = rows.filter((r) => r.state === 'open');
  const subject = `[${environment.toUpperCase()}][LOW][DIGEST] ${open.length} open, ${rows.length - open.length} resolved in last 24h – ${group}`;
  const lines = [`Daily low-importance digest for ${group} (${at(now)}).`, ''];
  for (const r of rows) {
    lines.push(`${r.id}  ${r.state.toUpperCase().padEnd(8)} ${r.service} / ${r.operation} (${r.cluster})  since ${at(r.first_failure_at)}  ${r.reason_code ?? ''}`);
    if (publicUrl) lines.push(`    ${publicUrl}/#/incidents/${r.id}`);
  }
  return { subject, body: lines.join('\n') };
}
