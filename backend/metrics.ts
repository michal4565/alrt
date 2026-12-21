import client from '@prometheus-io/client';

/** Prometheus metrics. Labels are bounded (check ids come from the catalog, never from requests). */
export function createMetrics() {
  const registry = new client.Registry();
  client.collectDefaultMetrics({ register: registry, prefix: 'pulse_process_' });
  const m = {
    registry,
    heartbeat: new client.Gauge({ name: 'pulse_scheduler_heartbeat_timestamp_seconds', help: 'Last completed scheduler tick (unix seconds). Alert if it stops advancing.', registers: [registry] }),
    leader: new client.Gauge({ name: 'pulse_scheduler_leader', help: '1 if this instance holds the scheduler lease', registers: [registry] }),
    queueDelay: new client.Histogram({
      name: 'pulse_check_queue_delay_seconds',
      help: 'Delay between a scheduled slot and probe start',
      buckets: [0.05, 0.25, 1, 2, 5, 15, 60],
      registers: [registry],
    }),
    results: new client.Counter({ name: 'pulse_check_results_total', help: 'Scheduled check results', labelNames: ['check_id', 'outcome', 'reason'] as const, registers: [registry] }),
    latency: new client.Histogram({
      name: 'pulse_check_latency_seconds',
      help: 'Probe latency for scheduled checks',
      labelNames: ['check_id'] as const,
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
      registers: [registry],
    }),
    stale: new client.Gauge({ name: 'pulse_checks_stale', help: 'Enabled checks with no result for more than two intervals', registers: [registry] }),
    skipped: new client.Counter({ name: 'pulse_schedule_skipped_total', help: 'Scheduled slots that did not run', labelNames: ['check_id', 'reason'] as const, registers: [registry] }),
    openIncidents: new client.Gauge({ name: 'pulse_incidents_open', help: 'Open incidents by importance', labelNames: ['importance'] as const, registers: [registry] }),
    mailAccepted: new client.Counter({ name: 'pulse_notifications_accepted_total', help: 'Notifications accepted by a provider', labelNames: ['transport'] as const, registers: [registry] }),
    mailFailures: new client.Counter({ name: 'pulse_notification_failures_total', help: 'Failed delivery attempts', labelNames: ['transport', 'exhausted'] as const, registers: [registry] }),
    mailPending: new client.Gauge({ name: 'pulse_notifications_pending', help: 'Notifications not yet accepted (pending, failed, blocked)', registers: [registry] }),
    mailBlocked: new client.Gauge({ name: 'pulse_notification_delivery_blocked', help: 'Notifications with no usable transport. Alert on > 0 from outside Pulse.', registers: [registry] }),
    faults: new client.Gauge({ name: 'pulse_monitoring_faults_open', help: 'Open monitoring faults (gaps, config errors, delivery problems)', registers: [registry] }),
    dbUp: new client.Gauge({ name: 'pulse_db_up', help: '1 if the last database ping succeeded', registers: [registry] }),
  };
  return m;
}
export type Metrics = ReturnType<typeof createMetrics>;
