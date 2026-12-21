import { localStamp } from '../../format';
import { createPortal } from 'react-dom';
import { useState } from 'react';
import { Drawer } from '../Overlays';
import { usePoll } from '../../services/api';

const labels = {
  all: 'Scheduled checks', ok: 'Successful checks', slow: 'Slow checks', failed: 'Failures and probe errors',
  response: 'Response times', passed: 'Passed checks', unavailable: 'Failed checks', completed: 'Completed checks',
};
type Selection = {
  from: number;
  to: number;
  filter: keyof typeof labels;
  scope?: string;
  check?: string;
};
type Row = {
  at: string; id: string; service: string; operation: string; scope: string;
  outcome: string; reason: string; ms: number | null; status: number | null;
};

export function useCheckResults() {
  const [selection, open] = useState<Selection | null>(null);
  return {
    open,
    drawer: selection && <CheckResults selection={selection} close={() => open(null)} />,
  };
}

function CheckResults({ selection, close }: { selection: Selection; close: () => void }) {
  const [offset, setOffset] = useState(0);
  const { from, to, filter, scope = 'all', check } = selection;
  const params = new URLSearchParams({ from: String(from), to: String(to), filter, scope, offset: String(offset) });
  if (check) params.set('check', check);
  const { data, error, loading } = usePoll<{ items: Row[]; more: boolean }>('/dashboard/results?' + params, 0);
  const stamp = localStamp;
  return createPortal(<div onClick={e => e.stopPropagation()}><Drawer title={labels[filter]} width={820} onClose={close}
    sub={stamp(from) + ' – ' + stamp(to)}
    foot={<>
      <button className="btn" disabled={!offset || loading} onClick={() => setOffset(offset - 50)}>Previous</button>
      <span className="small muted">Page {offset / 50 + 1}</span>
      <button className="btn" disabled={!data?.more || loading} onClick={() => setOffset(offset + 50)}>Next</button>
      <span className="spacer"/><button className="btn" onClick={close}>Back to chart</button>
    </>}>
    <p className="small muted">{scope === 'all' ? 'All scopes' : scope === 'internal' ? 'Internal' : 'External'} · Select a service to open its monitor.</p>
    {loading ? <p>Loading checks…</p> : error ? <p role="alert">{error.message}</p> :
      !data?.items.length ? <p>No matching scheduled checks in this interval.</p> :
      <div className="table-wrap"><table className="table">
        <thead><tr><th>Local time</th><th>Service</th><th>Result</th><th>HTTP</th><th>Duration</th></tr></thead>
        <tbody>{data.items.map(r => <tr key={r.at + r.id}>
          <td className="mono nowrap">{localStamp(r.at).slice(11)}</td>
          <td><a href={'#/monitors/' + encodeURIComponent(r.id)} onClick={close}>{r.service}</a>
            <div className="xs muted">{r.operation} · {r.scope}</div><div className="xs muted">{r.id}</div></td>
          <td><strong style={{color:r.outcome === 'ok' ? 'var(--ok)' : r.outcome === 'slow' ? 'var(--warn)' : 'var(--down)'}}>{r.outcome}</strong>
            {r.outcome !== 'ok' && <div className="xs muted">{r.reason}</div>}</td>
          <td>{r.status ?? '—'}</td><td>{r.ms == null ? '—' : r.ms + ' ms'}</td>
        </tr>)}</tbody>
      </table></div>}
  </Drawer></div>, document.body);
}
