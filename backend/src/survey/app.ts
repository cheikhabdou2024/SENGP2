import crypto from 'crypto';
import compression from 'compression';
import express, { Application, NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { SurveyRequest } from './auth';
import { surveyConfig } from './config';
import { surveyCors } from './cors';
import { ResponseUtil } from './http';
import { log } from './log';
import { hmacKey } from './rateLimit/keys';
import routes from './routes';

/**
 * Application Express DÉDIÉE de SEN GP Survey. Elle ne charge rien de la plateforme principale (ni `app.ts`, ni son pool, ni ses routes,
 * ni le limiteur partagé, ni Redis, ni paiements, ni téléversements). Une seule famille de routes : /api/v1/survey (25 routes).
 */
export const API_PREFIX = '/api/v1/survey';

/** Nombre de sauts de proxy de confiance (mesuré à l'étape G5). Obligatoire en production ; 0 à 3. */
export function resolveTrustProxyHops(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SURVEY_TRUST_PROXY_HOPS;
  if (raw === undefined || raw === '') {
    if (env.NODE_ENV === 'production') throw new Error('SURVEY_TRUST_PROXY_HOPS must be set in production (measured value, 0 to 3)');
    return 0;
  }
  if (!/^[0-3]$/.test(raw)) throw new Error('SURVEY_TRUST_PROXY_HOPS must be an integer from 0 to 3');
  return parseInt(raw, 10);
}

function requestContext(req: Request, res: Response, next: NextFunction): void {
  const r = req as SurveyRequest;
  r.requestId = crypto.randomUUID(); // généré côté serveur : jamais repris d'un en-tête du client
  res.setHeader('X-Request-Id', r.requestId);
  res.setHeader('Cache-Control', 'no-store');
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const secret = surveyConfig().secret;
    log.info({
      event: 'request',
      request_id: r.requestId,
      actor: r.surveyUser && secret ? hmacKey(secret, 'account', r.surveyUser.id).toString('hex').slice(0, 12) : null,
      role: r.surveyUser?.role ?? null,
      // Gabarit de route (ex. /api/v1/survey/campaigns/:id), jamais l'URL réelle ni la chaîne de requête.
      route: req.route ? `${req.baseUrl}${req.route.path}` : 'unmatched',
      status: res.statusCode,
      duration_ms: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
    });
  });
  next();
}

export function createSurveyApp(env: NodeJS.ProcessEnv = process.env): Application {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', resolveTrustProxyHops(env));
  app.use(requestContext);
  app.use(helmet());
  app.use(surveyCors);
  app.use(compression());
  app.use(express.json({ limit: '100kb' }));
  app.use(API_PREFIX, routes);
  // Toute autre route : 404 générique, sans signature de framework.
  app.use((_req, res) => {
    res.status(404).json({ success: false, error: 'Not found', message: 'Not found' });
  });
  // Gestion centralisée des erreurs : jamais de détail interne.
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const e = err as { type?: string; status?: number };
    if (e?.type === 'entity.parse.failed') return void ResponseUtil.badRequest(res, 'Invalid JSON body');
    if (e?.type === 'entity.too.large') return void res.status(413).json({ success: false, error: 'Payload too large', message: 'Payload too large' });
    log.error({ event: 'unhandled_error', request_id: (req as SurveyRequest).requestId, error_category: 'internal' });
    ResponseUtil.serverError(res);
  });
  return app;
}
