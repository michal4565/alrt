import type { Express } from 'express';
import { createOperationsController, type Operations } from '../controllers/operations.js';

export function registerHealth(app: Express, ctx: Operations) {
  const controller = createOperationsController(ctx);
  app.get('/healthz', (_req, res) => res.json({ status: 'ok' }));
  app.get('/healthz/scheduler', controller.heartbeat);
  app.get('/readyz', controller.ready);
  return controller;
}
