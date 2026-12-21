import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { HelpCircle } from 'lucide-react';

/**
 * Plain-language meaning of every term the console shows, so screens explain themselves on hover.
 * Keep each entry short: one sentence on what it is, one on how to read it.
 */
export const HELP = {
  // Health and status
  healthy: 'Up: the latest scheduled checks answered correctly and within the response-time budget.',
  degraded: 'Degraded: the API answers correctly but slower than its response-time budget, several checks in a row.',
  down: 'Down: the API failed enough consecutive checks to open an incident. On-call has been emailed.',
  pending: 'Failing: recent checks failed but not yet enough in a row to open an incident. Pulse keeps checking.',
  unknown: 'Awaiting data: no recent result, either because the monitor is new or a check is overdue.',
  disabled: 'Paused: the monitor is switched off. No checks run and no alerts are sent.',
  maintenance: 'Maintenance: a planned maintenance window is active. Checks run, but alerts are held.',
  config_error: 'Config error: the monitor cannot run as configured (for example a missing secret or a host that is not allowed).',
  open: 'Open: the incident is active and nobody has acknowledged it. Reminders and escalation continue.',
  acknowledged: 'Acknowledged: someone is working on it. Reminders and escalation stopped; monitoring continues.',
  resolved: 'Resolved: Pulse saw consecutive successful checks and closed the incident automatically.',
  closed: 'Closed: an operator ended the incident manually, without automatic recovery evidence.',
  critical: 'Critical health: at least one check is failing right now.',
  warning: 'Warning: slow, failing but not yet confirmed, or no recent data.',
  off: 'Paused: the monitor is switched off.',
  stale: 'Stale: the last result is older than twice the check interval, so the status shown may be out of date.',

  // Importance
  'imp-critical': 'Critical importance: business-critical API. Alerts go out immediately and escalate fastest.',
  'imp-high': 'High importance: important API. Alerts go out immediately with standard escalation.',
  'imp-medium': 'Medium importance: alerts go out, with longer reminder and escalation intervals.',
  'imp-low': 'Low importance: no immediate emails. Problems are collected into one daily digest.',
  'imp-unassigned': 'Unassigned importance: set an importance on the monitor so the right routing rules apply.',
  internal: 'Internal API: runs inside the company network or cluster.',
  external: 'External API: a third-party or public service reached over the internet.',

  // Measurements
  p95: 'p95 response time: 95% of successful checks finished at or below this time; only the slowest 5% took longer. Failed checks are not included.',
  p50: 'p50 (median): half of successful checks were faster than this, half slower.',
  avgResponse: 'Average response time of successful checks. Timeouts and failures are left out so they do not distort the average.',
  budget: 'Response-time budget: the slowest acceptable answer for this API. Slower answers count as slow, not failed.',
  availability: 'Availability: share of completed scheduled checks that passed. 99.9% means about 1 failed check in 1,000.',
  errorRate: 'Error rate: share of real requests to the API that returned server errors, taken from the traffic source (Prometheus) when one is mapped, otherwise from Pulse checks.',
  failedChecks: 'Failed checks: share of Pulse scheduled checks that failed in the selected time window.',
  traffic: 'Traffic: real requests per minute to this API, read from Prometheus. "Not mapped" means no traffic key is set for the monitor.',
  requests: 'Requests per minute across the APIs shown, from the traffic source. The total covers the whole selected time window.',
  checkResults: 'Each bar is a slice of time. Green checks passed, amber passed but exceeded the response-time budget, red failed or could not be verified. Select a segment to list those checks.',
  scheduledChecks: 'Scheduled checks completed in each time slice, split into internal passes, external passes and failures. The dashed line is the average response time.',
  incidents: 'An incident opens when a monitor fails enough consecutive checks. It stays open until recovery is confirmed or an operator closes it.',
  alertEmails: 'Alert emails accepted by the mail provider in the last 24 hours. Failed means the provider refused them; queued are waiting to be sent or retried.',
  window: 'Time window for every chart on this page, ending now. Times are shown in your device time zone.',
  scope: 'Show all APIs, only internal ones or only external ones. Applies to every panel on this page.',
  refresh: 'Load the latest data now. The page also refreshes by itself every 10 to 30 seconds.',
  map3d: 'Each tower is one API. Colour shows business importance. Height shows the metric you pick. Flashing towers are failing. Drag to rotate, scroll to zoom, select a tower for details.',
  mapHex: 'Each hexagon is one API, grouped by importance. Colour shows importance; a red ring means failing. Select a hexagon for details.',
  mapMetric: 'Choose what tower height represents: response time, traffic, error rate or importance.',
  busiest: 'APIs with the most requests in the selected window. Red bars have an error rate above 5%.',
  availabilityStrip: 'Each block is 30 minutes. Green 99.9% or better, amber 98-99.9%, red below 98%, grey no data. Select a block to list its checks.',
  activeAlerts: 'APIs that are failing, slow or awaiting confirmation right now, with the last error they returned. The dots show the last 30 results, newest on the right.',
  heartbeat: 'The scheduler records a heartbeat every few seconds. If it stops, checks are not running and the dashboard data is old.',
  environment: 'The environment this Pulse instance monitors (for example PROD or UAT). Each environment has its own database.',
  localTime: 'Times are shown in your device time zone. Hover any time for the full date.',
} as const;
export type HelpKey = keyof typeof HELP;

/** Small question-mark that shows an explanation on hover or keyboard focus. */
export function Hint({ k, text }: { k?: HelpKey; text?: string }) {
  const tip = text ?? (k ? HELP[k] : '');
  return (
    <span className="hint-i" tabIndex={0} role="img" aria-label={tip} data-tip={tip}>
      <HelpCircle size={13} aria-hidden />
    </span>
  );
}

/**
 * One floating tooltip for the whole console. Any element with a data-tip attribute shows it
 * on hover or keyboard focus, positioned so it never gets clipped by scrolling containers.
 */
export function TipLayer() {
  const [tip, setTip] = useState<{ text: string; x: number; y: number; below: boolean } | null>(null);
  const timer = useRef(0);
  useEffect(() => {
    let current: Element | null = null;
    const show = (el: Element) => {
      const text = el.getAttribute('data-tip');
      if (!text) return;
      const r = el.getBoundingClientRect();
      const below = r.top < 90;
      setTip({ text, x: Math.min(Math.max(r.left + r.width / 2, 170), window.innerWidth - 170), y: below ? r.bottom + 8 : r.top - 8, below });
    };
    const over = (e: Event) => {
      const el = (e.target as Element | null)?.closest?.('[data-tip]') ?? null;
      if (el === current) return;
      current = el;
      clearTimeout(timer.current);
      if (!el) return setTip(null);
      timer.current = window.setTimeout(() => show(el), e.type === 'focusin' ? 0 : 250);
    };
    const hide = () => {
      current = null;
      clearTimeout(timer.current);
      setTip(null);
    };
    const key = (e: KeyboardEvent) => e.key === 'Escape' && hide();
    document.addEventListener('pointerover', over);
    document.addEventListener('focusin', over);
    document.addEventListener('focusout', hide);
    document.addEventListener('scroll', hide, true);
    document.addEventListener('pointerdown', hide);
    document.addEventListener('keydown', key);
    return () => {
      clearTimeout(timer.current);
      document.removeEventListener('pointerover', over);
      document.removeEventListener('focusin', over);
      document.removeEventListener('focusout', hide);
      document.removeEventListener('scroll', hide, true);
      document.removeEventListener('pointerdown', hide);
      document.removeEventListener('keydown', key);
    };
  }, []);
  if (!tip) return null;
  return createPortal(
    <div className={`tip-float ${tip.below ? 'below' : ''}`} role="tooltip" style={{ left: tip.x, top: tip.y }}>
      {tip.text}
    </div>,
    document.body,
  );
}
