import { useState } from 'react';
import { Card, Field } from './index';
import { post, errorText } from '../services/api';
import type { MailConfig } from '../types';

type Templates = MailConfig['templates'];
const events = {open:'New incident',reminder:'Reminder',escalation:'Escalation',upgrade:'Degraded to down',resolved:'Recovered',closed:'Manually closed'};

export function AlertEditor({templates, change, admin}: {templates:Templates; change:(v:Templates)=>void; admin:boolean}) {
  const [event, choose] = useState('open');
  const [preview, show] = useState<{subject:string;body:string}|null>(null);
  const [error, setError] = useState('');
  const [loading, pending] = useState(false);
  const draft = templates[event] ?? {subject:'',message:''};
  function edit(patch: Partial<typeof draft>) {
    show(null);
    setError('');
    change({...templates,[event]:{...draft,...patch}});
  }
  async function render() {
    pending(true);
    setError('');
    show(null);
    try { show(await post('/mail/preview',{event,templates})); }
    catch(e) { setError(errorText(e)); }
    finally { pending(false); }
  }
  return <Card title="Automatic incident emails" desc="Choose an event and preview a simulated incident. Saving changes future emails only. Existing messages keep their original text.">
    <div className="stack">
      <Field label="Alert event">{id=><select id={id} className="select" disabled={loading} value={event} onChange={e=>{choose(e.target.value);show(null);setError('');}}>
        {Object.entries(events).map(([key,name])=><option key={key} value={key}>{name}</option>)}
      </select>}</Field>
      <Field label="Subject" hint="Leave blank to use the automatic subject.">{id=>
        <input id={id} className="input" maxLength={180} disabled={!admin||loading} placeholder="[{environment}][{importance}][{event}] {service} – {operation}" value={draft.subject} onChange={e=>edit({subject:e.target.value})}/>}</Field>
      <Field label="Message" hint="The incident facts and dashboard link follow this text automatically. For dictation, focus here and use your device’s voice typing if permitted. On Windows press Win + H.">{id=>
        <textarea id={id} rows={5} className="textarea" maxLength={3000} disabled={!admin||loading} placeholder="Please investigate {service} in {cluster}. Acknowledge incident {incident} when you take ownership." value={draft.message} onChange={e=>edit({message:e.target.value})}/>}</Field>
      <div className="small muted">Available placeholders<br/><code>{'{environment}  {importance}  {event}  {service}  {operation}  {cluster}  {incident}  {reason}  {duration}'}</code></div>
      <div className="row-wrap">
        <button type="button" className="btn" disabled={loading} onClick={render}>Preview email</button>
        {admin && <button type="button" className="btn" disabled={loading} onClick={()=>edit({subject:'',message:''})}>Restore this event</button>}
        <span className="small muted">Preview sends nothing.</span>
      </div>
      {error && <p role="alert">{error}</p>}
      {preview && <div><strong>{preview.subject}</strong><pre className="mail" style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{preview.body}</pre></div>}
    </div>
  </Card>;
}
