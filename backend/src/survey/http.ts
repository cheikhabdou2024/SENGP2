import { NextFunction, Request, Response } from 'express';
import { validationResult, ValidationChain } from 'express-validator';

/**
 * Réponses HTTP et validation propres à Survey (copie volontairement autonome : aucune dépendance au backend principal).
 * Forme des réponses identique à celle attendue par l'interface : { success, message?, data?, error?, errors?, meta? } ; en cas d'erreur, `error` et `message` portent le même texte.
 */
export class ResponseUtil {
  static success<T>(res: Response, data?: T, message?: string, meta?: unknown): Response {
    return res.status(200).json({ success: true, message, data, meta });
  }
  static created<T>(res: Response, data?: T, message?: string): Response {
    return res.status(201).json({ success: true, message: message || 'Resource created successfully', data });
  }
  static badRequest(res: Response, message: string, errors?: unknown[]): Response {
    return res.status(400).json({ success: false, error: message, message, errors });
  }
  static unauthorized(res: Response, message = 'Unauthorized'): Response {
    return res.status(401).json({ success: false, error: message, message });
  }
  static forbidden(res: Response, message = 'Forbidden'): Response {
    return res.status(403).json({ success: false, error: message, message });
  }
  static notFound(res: Response, message = 'Resource not found'): Response {
    return res.status(404).json({ success: false, error: message, message });
  }
  static conflict(res: Response, message: string): Response {
    return res.status(409).json({ success: false, error: message, message });
  }
  static tooMany(res: Response, retryAfterSeconds: number): Response {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryAfterSeconds))));
    return res.status(429).json({ success: false, error: 'Too many requests, try again later', message: 'Too many requests, try again later' });
  }
  /** 503 générique : jamais de détail de configuration ni d'erreur PostgreSQL. */
  static unavailable(res: Response): Response {
    return res.status(503).json({ success: false, error: 'Service temporarily unavailable', message: 'Service temporarily unavailable' });
  }
  static serverError(res: Response): Response {
    return res.status(500).json({ success: false, error: 'Internal server error', message: 'Internal server error' });
  }
}

/** Erreur métier du module, convertie en réponse HTTP par les routes. */
export class SurveyError extends Error {
  constructor(public status: number, message: string, public code?: string, public details?: unknown) {
    super(message);
  }
}

export function validate(validations: ValidationChain[]) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    await Promise.all(validations.map((v) => v.run(req)));
    const errors = validationResult(req);
    if (errors.isEmpty()) {
      next();
      return;
    }
    // La valeur rejetée n'est jamais renvoyée : un mot de passe ou un contact mal saisi ne doit pas revenir dans la réponse.
    ResponseUtil.badRequest(
      res,
      'Validation failed',
      errors.array().map((e: any) => ({ field: e.path ?? e.param, message: e.msg }))
    );
  };
}
