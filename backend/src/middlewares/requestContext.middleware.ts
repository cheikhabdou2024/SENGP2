import { randomUUID } from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { requestContextStorage } from '../utils/requestContext';

/**
 * Attribue un identifiant de corrélation à chaque requête et ouvre son contexte.
 * L'identifiant est TOUJOURS généré côté serveur (UUID opaque) : un X-Request-Id envoyé par le client est ignoré,
 * car il pourrait contenir une donnée personnelle (numéro de téléphone, e-mail...) qui serait ensuite journalisée.
 */
export function requestContext(req: Request, res: Response, next: NextFunction): void {
  const requestId = randomUUID();
  (req as any).id = requestId;
  res.setHeader('X-Request-Id', requestId);
  requestContextStorage.run({ requestId }, next);
}
