import type { Express } from 'express';
import type { ApiContext } from '../http/shared.js';
import { createSignInController } from '../controllers/session.js';

export function registerSignIn(app: Express, ctx: ApiContext) {
  const controller = createSignInController(ctx);
  app.get('/api/v1/auth/session', controller.session);
  app.post('/api/v1/auth/login', controller.login);
  app.post('/api/v1/auth/logout', controller.logout);
}
