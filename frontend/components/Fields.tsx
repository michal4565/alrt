import { Hint } from './Tips';
import { useId, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';

/** Longer explanations for form labels, shown on hover of the question mark beside the label. */
export const FIELD_HELP: Record<string, string> = {
  'Accepted HTTP status codes': 'Responses with any other status count as failed. Usually 200, or 200-299.',
  'Authentication': 'Credentials Pulse sends with the check. Profiles are managed in Settings and read secrets from the environment.',
  'Base URL': 'Scheme and host of the API, e.g. https://api.example.internal. The host must be on the allowed host list.',
  'Check every': 'How often the check runs. Shorter intervals detect problems sooner but add load to the API.',
  'Cluster or location': 'Where the API runs, e.g. the OpenShift cluster or region. Shown in alerts and used by routing rules.',
  'Contact point': 'Team emailed when this monitor opens an incident, in addition to any matching routing rules.',
  'Content type contains': 'Optional. The response Content-Type header must contain this text, e.g. application/json.',
  'Escalate after': 'If nobody acknowledges the incident within this time, the escalation contact is emailed.',
  'Latency budget (ms)': 'Slowest acceptable answer. Slower but correct answers count as slow (degraded), not failed.',
  'Monitor id': 'Permanent identifier used in links, reports and the API. Cannot be changed later.',
  'Offset within the interval': 'Shifts when in each interval the check runs, so many monitors do not fire at the same second.',
  'Open an incident after (failures)': 'Consecutive failed checks needed before an incident opens and alerts are sent. Higher values avoid alerts for one-off blips.',
  'Owner team': 'Team responsible for the API. Shown in alerts and reports, and emailed when routing says so.',
  'Reminder emails': 'How often to repeat the alert while the incident stays open and unacknowledged.',
  'Retry a failed request': 'Extra attempts within the same check before it counts as failed. Helps with brief network blips.',
  'Runbook URL': 'Link to the team instructions for fixing this API. Included in every alert email.',
  'Tags': 'Free labels used by routing rules and filters, e.g. payments or tier-1.',
  'Timeout (ms)': 'How long to wait for an answer before the check counts as failed.',
  'Used by': 'Workflows or teams that depend on this API. Listed as affected in alert emails.',
  'What a pass proves': 'Health endpoint: the service is up. End-to-end: a real business operation works. Alerts state which one, so readers know the real impact.',
  'Variables (JSON)': 'GraphQL variables sent with the query.',
  'Cluster is one of': 'The rule matches monitors in any of these clusters. Leave empty to match all.',
  'Service is one of': 'The rule matches these services. Leave empty to match all.',
  'Has any of these tags': 'The rule matches monitors carrying at least one of these tags.',
  'Escalate to': 'Contact point emailed when an incident is not acknowledged in time.',
  'Order': 'Rules are evaluated from the lowest number up. The first matching rule decides who is emailed.',
  'Starts': 'Start of the maintenance window, in your device time zone.',
  'Duration': 'How long the window lasts. Alerts are held during the window; checks keep running.',
  'Sender address': 'From address on alert emails. Must be allowed by your mail service.',
  'Service URL': 'Base URL of the internal notification (mail) service.',
  'Send path': 'Path on the mail service that accepts messages.',
  'Directory user ID': 'The user ID people sign in with, as known to the directory (LDAP).',
};

export function Field({ label, hint, error, children, full, help }: { label: string; hint?: ReactNode; error?: string | null; children: (id: string) => ReactNode; full?: boolean; help?: string }) {
  const id = useId();
  const tip = help ?? FIELD_HELP[label];
  return (
    <div className={`field ${full ? 'full' : ''}`}>
      <label htmlFor={id}>
        {label}
        {tip && <Hint text={tip} />}
      </label>
      {children(id)}
      {error ? <div className="error-text">{error}</div> : hint ? <div className="hint">{hint}</div> : null}
    </div>
  );
}

export function ChipsInput({ value, onChange, placeholder, id }: { value: string[]; onChange: (v: string[]) => void; placeholder?: string; id?: string }) {
  const [text, setText] = useState('');
  const add = () => {
    const parts = text
      .split(/[,\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length) onChange([...new Set([...value, ...parts])]);
    setText('');
  };
  return (
    <div className="stack-sm">
      <input
        id={id}
        className="input"
        value={text}
        placeholder={placeholder ?? 'Type and press Enter'}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault();
            add();
          }
        }}
        onBlur={add}
      />
      {value.length > 0 && (
        <div className="row-wrap">
          {value.map((v) => (
            <span className="chip" key={v}>
              {v}
              <button type="button" aria-label={`Remove ${v}`} onClick={() => onChange(value.filter((x) => x !== v))}>
                <X size={12} />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
