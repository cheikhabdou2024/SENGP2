/**
 * Configuration du module Enquête (SEN GP Survey).
 *
 * Le module est ISOLÉ de l'application principale :
 *  - sa propre base de connexion (SURVEY_DATABASE_URL), qui n'a accès qu'au schéma `survey` ;
 *  - son propre secret de jeton (SURVEY_JWT_SECRET), différent de JWT_SECRET ;
 *  - une audience de jeton dédiée.
 * Tant que ces variables ne sont pas toutes posées, le module est désactivé (503) et
 * l'API principale fonctionne exactement comme avant.
 */
export const SURVEY_AUDIENCE = 'survey';
export const SURVEY_ISSUER = 'sengp-survey';
export const SURVEY_DB_ROLE = 'survey_app';
export const SURVEY_SCHEMA = 'survey';

export interface SurveyConfig {
  enabled: boolean;
  /** Raison lisible quand le module est désactivé (jamais de valeur secrète). */
  reason?: string;
  secret?: string;
  expiresIn: string;
}

export function surveyConfig(env: NodeJS.ProcessEnv = process.env): SurveyConfig {
  const expiresIn = env.SURVEY_JWT_EXPIRES_IN || '12h';
  if (!env.SURVEY_DATABASE_URL) return { enabled: false, reason: 'SURVEY_DATABASE_URL is not set', expiresIn };
  const secret = env.SURVEY_JWT_SECRET;
  if (!secret) return { enabled: false, reason: 'SURVEY_JWT_SECRET is not set', expiresIn };
  if (secret.length < 32) return { enabled: false, reason: 'SURVEY_JWT_SECRET must be at least 32 characters', expiresIn };
  if (secret === env.JWT_SECRET) {
    return { enabled: false, reason: 'SURVEY_JWT_SECRET must differ from JWT_SECRET', expiresIn };
  }
  return { enabled: true, secret, expiresIn };
}
