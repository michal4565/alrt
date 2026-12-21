import type { Router } from 'express';
import type { ApiContext, Need } from '../http/shared.js';
import { createAccessController } from '../controllers/access.js';

export function registerAccess(api: Router, ctx: ApiContext, need: Need) {
  const controller = createAccessController(ctx);
  api.get('/users', need('admin'), controller.listUsers);
  api.post('/users', need('admin'), controller.createUser);
  api.patch('/users/:username', need('admin'), controller.updateUser);
  api.delete('/users/:username', need('admin'), controller.deleteUser);
  api.post('/users/:username/sign-out', need('admin'), controller.signOutUser);
  api.get('/mail/settings', need('operator'), controller.mailSettings);
  api.put('/mail/settings', need('admin'), controller.updateMail);
  api.post('/mail/settings/reset', need('admin'), controller.resetMail);
  api.post('/mail/preview', need('operator'), controller.previewMail);
  api.post('/mail/verify', need('admin'), controller.verifyMail);
  api.post('/mail/test', need('admin'), controller.testMail);
}
