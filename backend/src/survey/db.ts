import { Pool, PoolConfig } from 'pg';
import logger from '../utils/logger';

/**
 * Pool de connexions DÉDIÉ au module Enquête.
 *
 * Il se connecte avec le rôle restreint `survey_app` (SURVEY_DATABASE_URL), qui n'a aucun droit
 * sur les tables de l'application (users, missions, payments…). Il n'est jamais confondu avec
 * le pool principal (`config/database.ts`).
 */
let pool: Pool | null = null;

export function getSurveyPool(): Pool {
  if (pool) return pool;
  const url = process.env.SURVEY_DATABASE_URL;
  if (!url) throw new Error('SURVEY_DATABASE_URL is not set');
  const config: PoolConfig = {
    connectionString: url,
    max: parseInt(process.env.SURVEY_DB_POOL_MAX || '5', 10),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    // Filet de sécurité en plus du rôle : toute requête non qualifiée vise le schéma survey.
    options: '-c search_path=survey',
  };
  if (process.env.NODE_ENV === 'production' && !url.includes('sslmode=disable')) {
    config.ssl = { rejectUnauthorized: false };
  }
  pool = new Pool(config);
  pool.on('error', (err) => logger.error('Survey pool idle client error', { message: err.message }));
  return pool;
}

export async function closeSurveyPool(): Promise<void> {
  if (!pool) return;
  const p = pool;
  pool = null;
  await p.end();
}
