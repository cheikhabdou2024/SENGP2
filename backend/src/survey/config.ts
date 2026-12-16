/**
 * Configuration de SEN GP Survey (service dédié). Aucune valeur secrète n'est jamais journalisée.
 * Jeton propre : secret SURVEY_JWT_SECRET, audience `survey`, émetteur `sengp-survey`, durée 12 h.
 */
export const SURVEY_AUDIENCE = 'survey';
export const SURVEY_ISSUER = 'sengp-survey';
export const SURVEY_SCHEMA = 'survey';
export const SURVEY_TOKEN_EXPIRES_IN = '12h';

/** Rôles SQL (voir migrate/bootstrap). */
export const ROLE_OWNER = 'survey_owner';
export const ROLE_RATE_OWNER = 'survey_rate_owner';
export const ROLE_MIGRATOR = 'survey_migrator';
export const ROLE_APP = 'survey_app';
export const ROLE_ERASURE = 'survey_erasure';
export const ROLE_ERASURE_OPERATOR = 'survey_erasure_operator';
export const ROLE_PUBLISHER_OPERATOR = 'survey_publisher_operator';
/** Rôle de LECTURE SEULE des résultats (phase 4) : NOLOGIN, jamais d'accès à l'identité ni aux contacts des répondants. L'application l'endosse (SET LOCAL ROLE) pour ses requêtes de résultats. */
export const ROLE_REPORTING = 'survey_reporting';
export const SURVEY_DB_ROLE = ROLE_APP;

export interface SurveyConfig {
  enabled: boolean;
  /** Raison lisible quand le service est désactivé (jamais de valeur secrète). */
  reason?: string;
  secret?: string;
  expiresIn: string;
}

export function surveyConfig(env: NodeJS.ProcessEnv = process.env): SurveyConfig {
  const expiresIn = SURVEY_TOKEN_EXPIRES_IN;
  if (!env.SURVEY_DATABASE_URL) return { enabled: false, reason: 'SURVEY_DATABASE_URL is not set', expiresIn };
  const secret = env.SURVEY_JWT_SECRET;
  if (!secret) return { enabled: false, reason: 'SURVEY_JWT_SECRET is not set', expiresIn };
  if (secret.length < 32) return { enabled: false, reason: 'SURVEY_JWT_SECRET must be at least 32 characters', expiresIn };
  if (secret === env.JWT_SECRET) return { enabled: false, reason: 'SURVEY_JWT_SECRET must differ from JWT_SECRET', expiresIn };
  return { enabled: true, secret, expiresIn };
}
