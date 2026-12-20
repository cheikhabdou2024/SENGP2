/**
 * Environnement d'exécution du service Survey : « production » (par défaut) ou « formation ».
 *
 * L'environnement de formation contient des données SYNTHÉTIQUES et ne doit jamais partager de base ni de secret avec la production. Le garde ci-dessous
 * est une sécurité technique, pas une convention : au démarrage, le nom de la base doit correspondre à l'environnement annoncé, sinon le service refuse de démarrer.
 *   - SURVEY_ENV absent ou « production » : la base ne doit PAS porter « formation » dans son nom ;
 *   - SURVEY_ENV = « formation »          : la base DOIT porter « formation » dans son nom.
 * Une valeur inconnue de SURVEY_ENV est refusée (jamais interprétée comme production par défaut).
 */
export type SurveyEnvironment = 'production' | 'formation';

export class EnvironmentError extends Error {}

export function surveyEnvironment(env: NodeJS.ProcessEnv = process.env): SurveyEnvironment {
  const raw = (env.SURVEY_ENV || '').trim().toLowerCase();
  if (raw === '' || raw === 'production') return 'production';
  if (raw === 'formation') return 'formation';
  throw new EnvironmentError('SURVEY_ENV must be "production" or "formation"');
}

/** Nom de la base d'une URL PostgreSQL (sans la chaîne de connexion, jamais journalisée). */
export function databaseNameOf(rawUrl: string | undefined): string {
  if (!rawUrl) return '';
  try {
    return decodeURIComponent(new URL(rawUrl).pathname.replace(/^\//, ''));
  } catch {
    return '';
  }
}

export function assertEnvironmentMatchesDatabase(env: NodeJS.ProcessEnv = process.env): SurveyEnvironment {
  const environment = surveyEnvironment(env);
  const name = databaseNameOf(env.SURVEY_DATABASE_URL);
  const isFormationDb = /formation/i.test(name);
  if (environment === 'formation' && !isFormationDb) throw new EnvironmentError('the formation environment requires a database whose name contains "formation"');
  if (environment === 'production' && isFormationDb) throw new EnvironmentError('a "formation" database cannot be used by the production environment');
  return environment;
}
