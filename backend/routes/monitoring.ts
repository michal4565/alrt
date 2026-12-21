import type { createCheckViews } from '../controllers/checkViews.js';
import type { Router } from 'express';
import type { ApiContext, Need } from '../http/shared.js';
import { createMonitoringController } from '../controllers/monitoring.js';

export function registerMonitoring(api: Router, ctx: ApiContext, need: Need, checkViews: ReturnType<typeof createCheckViews>) {
  const controller = createMonitoringController(ctx, checkViews);
  api.get('/me', controller.me);
  api.get('/summary', controller.summary);
  api.get('/checks', controller.listChecks);
  api.get('/checks/:id', controller.getCheck);
  api.get('/checks/:id/results', controller.results);
  api.post('/checks/:id/run', need('operator'), controller.runCheck);
  api.get('/incidents', controller.listIncidents);
  api.get('/incidents/:id', controller.getIncident);
  api.post('/incidents/:id/ack', need('operator'), controller.acknowledge);
  api.get('/suppressions', controller.listSuppressions);
  api.post('/suppressions', need('operator'), controller.createSuppression);
  api.delete('/suppressions/:id', need('operator'), controller.deleteSuppression);
  api.get('/notifications', controller.notifications);
  api.post('/notifications/:id/retry', need('operator'), controller.retryNotification);
  api.get('/faults', controller.faults);
  api.get('/config', controller.config);
  api.get('/audit', need('admin'), controller.auditLog);
  api.get('/export/:kind.csv', controller.exportCsv);
}
