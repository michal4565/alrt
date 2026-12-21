import type { Router } from 'express';
import type { ApiContext, Need } from '../http/shared.js';
import { createDemoController } from '../controllers/demo.js';

export function registerDemo(api: Router, ctx: ApiContext, need: Need) {
  const controller = createDemoController(ctx);
  api.get('/demo/targets', controller.targets);
  api.post('/demo/targets/:id', need('operator'), controller.setMode);
  api.post('/demo/reset', need('operator'), controller.reset);
  api.post('/demo/run-now', need('operator'), controller.runNow);
  api.get('/demo/mail', controller.mail);
}
