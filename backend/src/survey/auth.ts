import { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { ResponseUtil } from './http';
import { log } from './log';
import { SURVEY_AUDIENCE, SURVEY_ISSUER, surveyConfig } from './config';
import { getSurveyPool } from './db';
import { can, SurveyRole } from './permissions';

export interface SurveyUser {
  id: string;
  email: string;
  full_name: string;
  role: SurveyRole;
  supervisor_id: string | null;
  must_change_password: boolean;
}

export interface SurveyRequest extends Request {
  surveyUser?: SurveyUser;
  requestId?: string;
}

interface SurveyTokenPayload {
  sub: string;
  role: SurveyRole;
  tv: number;
}

export function signSurveyToken(account: { id: string; role: SurveyRole }, tokenVersion: number): string {
  const cfg = surveyConfig();
  if (!cfg.enabled || !cfg.secret) throw new Error('Survey is not configured');
  const payload: SurveyTokenPayload = { sub: account.id, role: account.role, tv: tokenVersion };
  return jwt.sign(payload, cfg.secret, {
    algorithm: 'HS256',
    audience: SURVEY_AUDIENCE,
    issuer: SURVEY_ISSUER,
    expiresIn: cfg.expiresIn,
  } as jwt.SignOptions);
}

/** Tant que le service n'est pas configuré, toutes ses routes métier répondent 503 générique. */
export function surveyEnabledGate(_req: Request, res: Response, next: NextFunction): void {
  const cfg = surveyConfig();
  if (!cfg.enabled) {
    log.error({ event: 'survey_disabled', error_category: 'config' });
    ResponseUtil.unavailable(res);
    return;
  }
  next();
}

// Routes accessibles même quand le mot de passe provisoire doit encore être changé.
const ALLOWED_WHILE_CHANGE_REQUIRED = new Set(['/auth/me', '/auth/change-password']);

/**
 * Authentifie une requête avec un jeton Survey (secret, audience et émetteur dédiés), puis relit le compte en base :
 * statut, rôle et version de jeton doivent correspondre. Un jeton SEN GP (autre secret, autre audience) est refusé ici.
 * Une panne de base ne donne JAMAIS un accès : 503 générique.
 */
export async function surveyAuth(req: SurveyRequest, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    ResponseUtil.unauthorized(res, 'No token provided');
    return;
  }
  const cfg = surveyConfig();
  if (!cfg.enabled || !cfg.secret) {
    ResponseUtil.unavailable(res);
    return;
  }
  let decoded: SurveyTokenPayload;
  try {
    decoded = jwt.verify(header.substring(7), cfg.secret, {
      algorithms: ['HS256'],
      audience: SURVEY_AUDIENCE,
      issuer: SURVEY_ISSUER,
    }) as unknown as SurveyTokenPayload;
  } catch (e: any) {
    if (e?.name === 'TokenExpiredError') ResponseUtil.unauthorized(res, 'Token expired');
    else ResponseUtil.unauthorized(res, 'Invalid token');
    return;
  }
  if (typeof decoded.sub !== 'string' || !/^[0-9a-f-]{36}$/i.test(decoded.sub)) {
    ResponseUtil.unauthorized(res, 'Invalid token');
    return;
  }
  try {
    const r = await getSurveyPool().query(
      `SELECT id, email, full_name, role, status, supervisor_id, token_version, must_change_password
         FROM survey.accounts WHERE id = $1`,
      [decoded.sub]
    );
    const a = r.rows[0];
    if (!a || a.status !== 'active' || a.role !== decoded.role || Number(a.token_version) !== Number(decoded.tv)) {
      ResponseUtil.unauthorized(res, 'Session expired or revoked');
      return;
    }
    req.surveyUser = {
      id: a.id,
      email: a.email,
      full_name: a.full_name,
      role: a.role,
      supervisor_id: a.supervisor_id,
      must_change_password: a.must_change_password,
    };
    if (a.must_change_password && !ALLOWED_WHILE_CHANGE_REQUIRED.has(req.path)) {
      res.status(403).json({ success: false, error: 'Password change required', code: 'PASSWORD_CHANGE_REQUIRED' });
      return;
    }
    next();
  } catch {
    log.error({ event: 'auth_lookup_failed', request_id: req.requestId, error_category: 'db_unavailable' });
    ResponseUtil.unavailable(res);
  }
}

export function requireSurveyPermission(permission: string) {
  return (req: SurveyRequest, res: Response, next: NextFunction): void => {
    if (!can(req.surveyUser?.role, permission)) {
      ResponseUtil.forbidden(res, 'Insufficient permissions');
      return;
    }
    next();
  };
}
