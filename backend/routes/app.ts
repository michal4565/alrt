import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { CatalogError } from '../config/catalog.js';
import { ConfigConflict, ConfigNotFound } from '../config/store.js';
import { newId } from '../engine/support.js';
import { createAuthenticator, hasRole, type Role } from '../middleware/auth.js';
import { UsageService } from '../usage/usage.js';
import { HttpError, type ApiContext } from '../http/shared.js';
import { registerMonitoring } from './monitoring.js';
import { registerDemo } from './demo.js';
import { registerManagement } from './management.js';
import { registerAccess } from './access.js';
import { registerRecords } from './records.js';
import { registerLive } from './live.js';
import { registerSignIn } from './session.js';
import { registerHealth } from './operations.js';
import { createCheckViews } from '../controllers/checkViews.js';

export function createApp(ctx: ApiContext): express.Express {
  const { db, settings, clock } = ctx;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  const authenticate = createAuthenticator(settings, ctx.env, ctx.users, () => clock.now());

  app.use((req, res, next) => {
    const incoming = req.header('x-correlation-id');
    req.correlationId = incoming && /^[A-Za-z0-9-]{8,64}$/.test(incoming) ? incoming : newId();
    res.setHeader('x-correlation-id', req.correlationId);
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (settings.mode === 'production') res.setHeader('strict-transport-security', 'max-age=31536000');
    next();
  });

  // ---- health (unauthenticated, no dependency on monitored APIs)
  const operations = registerHealth(app, ctx);
  app.use('/api/v1/config/import', express.json({ limit: '2mb' }));
  app.use(['/api/v1/config', '/api/v1/monitors'], express.json({ limit: '256kb' }));
  app.use(express.json({ limit: '16kb' }));

  registerSignIn(app, ctx);

  // ---- authentication for everything under /api and /metrics
  app.use(['/api', '/metrics'], (req: Request, _res: Response, next: NextFunction) => {
    // Cookie sessions: a state-changing request must carry a header a cross-site form cannot set.
    if (settings.auth.mode === 'ldap' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.header('x-pulse-request') !== '1') {
      return next(new HttpError(403, 'missing request header'));
    }
    authenticate(req)
      .then((actor) => {
        if (!actor) return next(new HttpError(401, 'authentication required'));
        if ((actor.role as string) === 'none') return next(new HttpError(403, 'no Pulse role is assigned to this identity'));
        req.actor = actor;
        next();
      })
      .catch(() => next(new HttpError(401, 'authentication required')));
  });

  const need = (role: Role) => (req: Request, _res: Response, next: NextFunction) => (hasRole(req.actor, role) ? next() : next(new HttpError(403, `requires ${role} role`)));

  app.get('/metrics', need('viewer'), operations.metrics);

  const api = express.Router();
  app.use('/api/v1', api);

  const checkViews = createCheckViews(ctx);
  registerMonitoring(api, ctx, need, checkViews);
  if (settings.mode === 'local' && settings.demoControls && ctx.mock) registerDemo(api, ctx, need);
  registerManagement(api, ctx, need);
  registerAccess(api, ctx, need);
  registerRecords(api, ctx, need);
  registerLive(api, ctx, need, new UsageService({ db, settings, env: ctx.env, catalog: ctx.catalog, now: () => clock.now(), ca: ctx.probe.ca }), checkViews);

  api.use((_req, _res, next) => next(new HttpError(404, 'not found')));

  // ---- built UI (single page, hash routing)
  const uiDir = ctx.uiDir ?? resolve('dist/ui');
  if (existsSync(join(uiDir, 'index.html'))) {
    app.use(express.static(uiDir, { index: 'index.html', maxAge: '1h', setHeaders: (res, p) => p.endsWith('index.html') && res.setHeader('cache-control', 'no-store') }));
  } else {
    app.get('/', (_req, res) => res.type('text').send('Orion Pulse API is running. Build the UI with `npm run build`.'));
  }

  app.use(function handleApiError(err: unknown, req: Request, res: Response, _next: NextFunction) {
    if (err instanceof CatalogError) {
      res.status(422).setHeader('cache-control', 'no-store').json({ error: 'the change would make the configuration invalid; nothing was saved', issues: err.issues.filter((i) => i.severity === 'error'), correlationId: req.correlationId });
      return;
    }
    if (err instanceof ConfigConflict || err instanceof ConfigNotFound) {
      res.status(err instanceof ConfigConflict ? 409 : 404).setHeader('cache-control', 'no-store').json({ error: err.message, correlationId: req.correlationId });
      return;
    }
    const status = err instanceof HttpError ? err.status : (err as { type?: string })?.type === 'entity.parse.failed' ? 400 : 500;
    if (status >= 500) ctx.log.error('request failed', { path: req.path, correlationId: req.correlationId, errCode: (err as { code?: string })?.code ?? 'INTERNAL' });
    res.status(status).setHeader('cache-control', 'no-store').json({ error: err instanceof HttpError ? err.message : status === 400 ? 'invalid request body' : 'internal error', correlationId: req.correlationId });
  });
  return app;
}

/** Separate operations listener for probes and Prometheus (token protected); no UI or API here. */
export function createOpsApp(ctx: Pick<ApiContext, 'db' | 'metrics' | 'catalog' | 'settings' | 'env' | 'clock'>): express.Express {
  const app = express();
  app.disable('x-powered-by');
  const operations = registerHealth(app, ctx);
  app.get('/metrics', operations.opsMetrics);
  return app;
}
