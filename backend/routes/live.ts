import type { Router } from 'express';
import type { ApiContext, Need } from '../http/shared.js';
import type { UsageService } from '../usage/usage.js';
import { createLiveController } from '../controllers/live.js';

export function registerLive(api: Router, ctx: ApiContext, need: Need, usage: UsageService, checkViews: (now: number) => Promise<Record<string, unknown>[]>) {
  const controller = createLiveController(ctx, usage, checkViews);
  api.get('/dashboard/results', need('viewer'), controller.results);
  api.get('/dashboard/live', need('viewer'), controller.dashboard);
  api.get('/usage', need('viewer'), controller.usageStats);
  api.get('/problems', need('viewer'), controller.problems);
}
