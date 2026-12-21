import type { Router } from 'express';
import type { ApiContext, Need } from '../http/shared.js';
import { createManagementController } from '../controllers/management.js';

export function registerManagement(api: Router, ctx: ApiContext, need: Need) {
  const controller = createManagementController(ctx);
  api.get('/meta', controller.metadata);
  api.get('/config/export', need('admin'), controller.exportCatalog);
  api.post('/config/import', need('admin'), controller.importCatalog);
  api.post('/config/validate', need('admin'), controller.validate);
  api.get('/config/history', controller.history);
  api.get('/config/:kind', controller.listEntities);
  api.get('/config/:kind/:id', controller.getEntity);
  // Editors may manage monitor definitions. Global settings, routing and credentials stay admin-only.
  const canWrite: import('express').RequestHandler = (req, res, next) =>
    need(req.params.kind === 'monitor' ? 'operator' : 'admin')(req, res, next);
  api.put('/config/:kind/:id', canWrite, controller.putEntity);
  api.delete('/config/:kind/:id', canWrite, controller.deleteEntity);
  api.post('/monitors/:id/enabled', need('operator'), controller.setEnabled);
  api.post('/monitors/:id/interval', need('operator'), controller.setIntervalPolicy);
  api.post('/monitors/test', need('operator'), controller.testMonitor);
  api.post('/incidents/:id/close', need('operator'), controller.closeIncident);
  api.post('/incidents/:id/notes', need('operator'), controller.addNote);
  api.put('/incidents/:id/review', need('operator'), controller.reviewIncident);
  api.get('/uptime', controller.uptime);
  api.get('/reports', controller.reports);
  api.get('/monitors/:id/definition', controller.definition);
}
