import { NextFunction, Response } from 'express';
import { ResponseUtil } from '../http';
import { log } from '../log';
import { surveyConfig } from '../config';
import type { SurveyRequest } from '../auth';
import { consume, LimiterUnavailable } from './limiter';

/**
 * Limiteur des requêtes authentifiées : lectures (GET) et écritures, par compte. Appliqué APRÈS l'authentification.
 * Le type de chaque route est EXPLICITE dans routes.ts (`limitRead` / `limitWrite`), et un test vérifie qu'aucune route métier n'en est dépourvue.
 * Si le stockage des compteurs est indisponible, la requête est REFUSÉE (503) : aucun contournement en mémoire.
 */
export type RateKind = 'read' | 'write';

function make(kind: RateKind) {
  const mw = async (req: SurveyRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const secret = surveyConfig().secret!;
      const r = await consume(secret, kind, req.surveyUser!.id);
      if (!r.allowed) {
        log.warn({ event: 'rate_limited', request_id: req.requestId, bucket: kind, status: 429 });
        ResponseUtil.tooMany(res, r.retryAfterSeconds);
        return;
      }
      next();
    } catch (e) {
      log.error({ event: 'limiter_unavailable', request_id: req.requestId, error_category: e instanceof LimiterUnavailable ? 'limiter_unavailable' : 'internal' });
      ResponseUtil.unavailable(res);
    }
  };
  (mw as unknown as { rateKind: RateKind }).rateKind = kind;
  return mw;
}

export const limitRead = make('read');
export const limitWrite = make('write');
export const rateKindOf = (fn: unknown): RateKind | undefined => (fn as { rateKind?: RateKind }).rateKind;
