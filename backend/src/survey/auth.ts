import { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { ResponseUtil } from './http';
import { log } from './log';
import { SURVEY_AUDIENCE, SURVEY_ISSUER, surveyConfig } from './config';
import { getSurveyPool } from './db';
import { can, SurveyRole } from './permissions';
import { mfaRequiredForAdmins } from './mfa.service';

export interface SurveyUser {
  id: string;
  email: string;
  full_name: string;
  role: SurveyRole;
  supervisor_id: string | null;
  must_change_password: boolean;
  /** Administrateur sans second facteur confirmé alors qu'il est exigé : seules les routes d'activation du second facteur sont permises. */
  mfa_enrollment_required?: boolean;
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

export const MFA_AUDIENCE = 'survey-mfa';
/** Jeton court (5 minutes) délivré APRÈS le mot de passe et avant le second facteur : il ne donne accès à aucune route métier (autre audience). */
export function signMfaToken(accountId: string, tokenVersion: number): string {
  const cfg = surveyConfig();
  if (!cfg.enabled || !cfg.secret) throw new Error('Survey is not configured');
  return jwt.sign({ sub: accountId, tv: tokenVersion }, cfg.secret, { algorithm: 'HS256', audience: MFA_AUDIENCE, issuer: SURVEY_ISSUER, expiresIn: '5m' } as jwt.SignOptions);
}
export function verifyMfaToken(token: string): { sub: string; tv: number } | null {
  const cfg = surveyConfig();
  if (!cfg.enabled || !cfg.secret) return null;
  try {
    const d = jwt.verify(token, cfg.secret, { algorithms: ['HS256'], audience: MFA_AUDIENCE, issuer: SURVEY_ISSUER }) as unknown as { sub: string; tv: number };
    return typeof d.sub === 'string' && /^[0-9a-f-]{36}$/i.test(d.sub) ? d : null;
  } catch { return null; }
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
const ALLOWED_WHILE_MFA_ENROLLMENT = new Set(['/auth/me', '/auth/change-password', '/auth/2fa', '/auth/2fa/begin', '/auth/2fa/confirm']);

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
      `SELECT a.id, a.email, a.full_name, a.role, a.status, a.supervisor_id, a.token_version, a.must_change_password,
              EXISTS (SELECT 1 FROM survey.account_totp t WHERE t.account_id = a.id AND t.confirmed_at IS NOT NULL) AS has_totp
         FROM survey.accounts a WHERE a.id = $1`,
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
      mfa_enrollment_required: a.role === 'survey_admin' && mfaRequiredForAdmins() && !a.has_totp,
    };
    if (a.must_change_password && !ALLOWED_WHILE_CHANGE_REQUIRED.has(req.path)) {
      res.status(403).json({ success: false, error: 'Password change required', code: 'PASSWORD_CHANGE_REQUIRED' });
      return;
    }
    if (req.surveyUser.mfa_enrollment_required && !ALLOWED_WHILE_MFA_ENROLLMENT.has(req.path)) {
      res.status(403).json({ success: false, error: 'Two-factor authentication must be enabled first', code: 'MFA_ENROLLMENT_REQUIRED' });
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
