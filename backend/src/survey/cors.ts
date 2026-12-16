import cors from 'cors';
import { surveyEnvironment } from './environment';

/**
 * CORS de Survey : UNE seule origine selon l'environnement. Ni sengp.co, ni www.sengp.co, ni enquete.sengp.co, ni *.vercel.app, ni localhost, ni « * ».
 *   - production : https://campagne.sengp.co ;
 *   - formation (SURVEY_ENV=formation) : https://formation.sengp.co.
 * CORS ne protège que les navigateurs : ce n'est ni une authentification ni une défense contre les clients non navigateurs.
 */
export const SURVEY_ALLOWED_ORIGIN = 'https://campagne.sengp.co';
export const SURVEY_FORMATION_ORIGIN = 'https://formation.sengp.co';

export function allowedOrigin(env: NodeJS.ProcessEnv = process.env): string {
  try {
    return surveyEnvironment(env) === 'formation' ? SURVEY_FORMATION_ORIGIN : SURVEY_ALLOWED_ORIGIN;
  } catch {
    return SURVEY_ALLOWED_ORIGIN; // valeur d'environnement invalide : le démarrage échoue de toute façon (environment.ts), jamais d'origine élargie
  }
}

export const surveyCors = cors({
  origin: (origin, callback) => {
    const allowed = allowedOrigin();
    callback(null, origin === allowed ? allowed : false);
  },
  credentials: false,
  methods: ['GET', 'POST', 'PATCH', 'PUT', 'OPTIONS'],
  allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'],
  exposedHeaders: ['Idempotency-Replayed', 'Retry-After', 'Content-Disposition', 'X-Export-Sha256', 'X-Export-Rows'],
  maxAge: 600,
});
