import type { Db } from '../db/db.js';
import type { IncidentRow } from '../engine/incidents.js';
import { guidance, incidentFacts } from '../engine/incidentFacts.js';
import { humanDuration } from '../util/time.js';
import { bodyFor, subjectFor, type IncidentView, type NotifyEvent } from './templates.js';
import { MailSettingsError } from './mailSettings.js';

export const editableEvents = ['open','reminder','escalation','upgrade','resolved','closed'];
export type AlertText = Record<string,{subject:string; message:string}>;

export function validateText(value: unknown): AlertText {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new MailSettingsError('Expected alert templates.');
  const result: AlertText = {};
  for (const [event, item] of Object.entries(value)) {
    if (!editableEvents.includes(event) || typeof item?.subject !== 'string' || typeof item.message !== 'string' ||
        item.subject.length > 180 || item.message.length > 3000 || /[\r\n\0]/.test(item.subject) || item.message.includes('\0'))
      throw new MailSettingsError('Invalid alert text. Use a single-line subject up to 180 characters and a message up to 3000.');
    const rest = (item.subject + ' ' + item.message).replace(/\{(service|operation|environment|importance|event|incident|reason|duration|cluster)\}/g,'');
    if (/[{}]/.test(rest)) throw new MailSettingsError('Unknown placeholder. Use the tokens shown in the editor.');
    result[event] = {subject:item.subject.trim(), message:item.message.trim()};
  }
  return result;
}

function compose(event: NotifyEvent, inc: IncidentView, ctx: Parameters<typeof bodyFor>[3],
  check: Parameters<typeof bodyFor>[2], facts: Awaited<ReturnType<typeof incidentFacts>>, text: AlertText) {
  const values:Record<string,string> = {service:inc.service,operation:inc.operation,environment:inc.environment.toUpperCase(),
    importance:inc.importance.toUpperCase(),event:event.toUpperCase(),incident:inc.id,reason:inc.reason_code ?? 'Unknown',
    duration:humanDuration((inc.resolved_at ?? ctx.now) - inc.first_failure_at),cluster:inc.cluster};
  const expand = (s:string) => s.replace(/\{(\w+)\}/g,(_,k)=>values[k] ?? '');
  const custom = text[event];
  const subject = custom?.subject ? expand(custom.subject) : subjectFor(event,inc,ctx.combinedReminder);
  const body = bodyFor(event,inc,check,{...ctx,facts});
  return {subject:subject.replace(/[\r\n]/g,' '), body:custom?.message ? expand(custom.message)+'\n\n'+body : body};
}

export async function composeAlert(db: Db, event:NotifyEvent, inc:IncidentRow, check:Parameters<typeof bodyFor>[2], ctx:Parameters<typeof bodyFor>[3]) {
  const row = await db.get<{v:string}>("SELECT v FROM app_settings WHERE k = 'mail'");
  const text: AlertText = row ? JSON.parse(row.v).templates ?? {} : {};
  return compose(event,inc,ctx,check,await incidentFacts(db,inc,ctx.now),text);
}

export function previewAlert(event:NotifyEvent, text:AlertText, now:number, publicUrl:string, timeZone?:string) {
  const done = event === 'resolved' || event === 'closed';
  const inc:IncidentView = {
    id:'EXAMPLE-42', service:'Payments API', operation:'Readiness', environment:'prod', importance:'critical',
    kind:'down',state:done?event:'open',cluster:'central', first_failure_at:now-300000,opened_at:now-270000,
    last_failure_at:now-60000,last_success_before:now-330000,resolved_at:done?now:null,
    acknowledged_at:null,acknowledged_by:null,reason_code:'HTTP_STATUS',reason_class:'availability',
    detail:'HTTP 503, expected 200',observed:'HTTP 503',expected:'HTTP 200',failed_checks:9,
  };
  return compose(event,inc,{now,publicUrl,timeZone,groups:['on-call'],owner:'payments'},undefined,
    {checks:done?11:9, retries:3,partial:false,reportedAt:new Date(now-269000).toISOString(),status:503,
      correlation:'example-request',suggestion:guidance('HTTP_STATUS',503)},text);
}
