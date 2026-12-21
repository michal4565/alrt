import { HELP } from './Tips';
import { AlertTriangle, CheckCircle2, Info, XCircle, CircleSlash, Wrench, HelpCircle, Clock, OctagonAlert } from 'lucide-react';

export const STATUS: Record<string, { label: string; tone: string; icon: typeof Info }> = {
  healthy: { label: 'Up', tone: 'ok', icon: CheckCircle2 },
  degraded: { label: 'Degraded', tone: 'warn', icon: AlertTriangle },
  down: { label: 'Down', tone: 'down', icon: OctagonAlert },
  pending: { label: 'Failing', tone: 'warn', icon: AlertTriangle },
  unknown: { label: 'Awaiting data', tone: '', icon: HelpCircle },
  disabled: { label: 'Paused', tone: '', icon: CircleSlash },
  maintenance: { label: 'Maintenance', tone: 'maint', icon: Wrench },
  config_error: { label: 'Config error', tone: 'down', icon: XCircle },
  open: { label: 'Open', tone: 'down', icon: OctagonAlert },
  acknowledged: { label: 'Acknowledged', tone: 'warn', icon: Clock },
  resolved: { label: 'Resolved', tone: 'ok', icon: CheckCircle2 },
  closed: { label: 'Closed', tone: '', icon: CircleSlash },
};

export function StatusBadge({ status, label }: { status: string; label?: string }) {
  const s = STATUS[status] ?? { label: status, tone: '', icon: HelpCircle };
  const Icon = s.icon;
  return (
    <span className={`badge ${s.tone}`} data-tip={(HELP as Record<string, string>)[status]}>
      <Icon size={12} aria-hidden />
      {label ?? s.label}
    </span>
  );
}

export function StatusDot({ status }: { status: string }) {
  const tone = STATUS[status]?.tone ?? '';
  const label = STATUS[status]?.label ?? status;
  return <span className={`dot ${tone}`} data-tip={(HELP as Record<string, string>)[status] ?? label} aria-label={label} role="img" />;
}

export function Imp({ value }: { value: string }) {
  return <span className={`imp ${value}`} data-tip={(HELP as Record<string, string>)[`imp-${value}`]}>{value}</span>;
}

export function incidentStatus(i: { state: string; acknowledgedAt: string | null }) {
  return i.state === 'open' ? (i.acknowledgedAt ? 'acknowledged' : 'open') : i.state;
}
