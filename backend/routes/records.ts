import type { Router } from 'express';
import type { ApiContext, Need } from '../http/shared.js';
import { createRecordsController } from '../controllers/records.js';

/** Activity tracking, the copy to the database, and reports read from the database. */
export function registerRecords(api: Router, ctx: ApiContext, need: Need) {
  const controller = createRecordsController(ctx);
  api.post('/activity', need('viewer'), controller.activity);
  api.get('/database', need('admin'), controller.syncStatus);
  api.post('/database/sync', need('admin'), controller.syncNow);
  api.post('/database/retry', need('admin'), controller.retryStuck);
  api.get('/records/:kind', need('viewer'), controller.report);
}
