import { randomUUID } from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { requestContextStorage } from '../utils/requestContext';

/** Attribue un identifiant de corrélation à chaque requête (X-Request-Id valide repris, sinon généré) et ouvre son contexte. */
export function requestContext(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('x-request-id');
  const requestId = incoming && /^[A-Za-z0-9._-]{8,64}$/.test(incoming) ? incoming : randomUUID();
  (req as any).id = requestId;
  res.setHeader('X-Request-Id', requestId);
  requestContextStorage.run({ requestId }, next);
}
