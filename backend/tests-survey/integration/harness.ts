import request from 'supertest';
import { Application } from 'express';
import { Pool } from 'pg';
import { closeSurveyPool } from '../../src/survey/db';
import { bootstrapSurvey, runSurveyMigrations } from '../../src/survey/migrate';
import { QUESTIONNAIRE_V1, seedQuestionnaireUnchecked } from '../../src/survey/questionnaire/seed';
import { assertConnectedToTestDatabase } from '../../tests/integration/testDatabaseGuard';

/**
 * Socle des tests d'intégration Survey. Le COMPTE DE TEST (superuser local de la base jetable) sert uniquement à préparer les données
 * et à vérifier l'état réel ; l'application, elle, se connecte TOUJOURS avec le rôle restreint `survey_app`, comme en production.
 */
export const APP_PASSWORD = 'survey-app-test-password-0123456789';
export const MIGRATOR_PASSWORD = 'survey-migrator-test-password-0123456789';
export const ERASURE_OPERATOR_PASSWORD = 'survey-erasure-operator-test-password-0123456789';
export const PUBLISHER_OPERATOR_PASSWORD = 'survey-publisher-operator-test-password-0123456789';
export const SURVEY_SECRET = process.env.SURVEY_JWT_SECRET as string;

let admin: Pool | null = null;

/** Pool du compte de test (superuser local) : préparation et vérification, jamais utilisé par l'application. */
export function adminPool(): Pool {
  if (!admin) admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 });
  return admin;
}

export function urlFor(user: string, password: string): string {
  const u = new URL(process.env.TEST_DATABASE_URL as string);
  u.username = user;
  u.password = password;
  u.search = '?sslmode=disable';
  return u.toString();
}
export const appUrl = () => urlFor('survey_app', APP_PASSWORD);
export const migratorUrl = () => urlFor('survey_migrator', MIGRATOR_PASSWORD);
export const erasureOperatorUrl = () => urlFor('survey_erasure_operator', ERASURE_OPERATOR_PASSWORD);
export const publisherOperatorUrl = () => urlFor('survey_publisher_operator', PUBLISHER_OPERATOR_PASSWORD);

/** Tables de SEN GP simulées (vides) pour prouver que le rôle Survey ne les atteint pas. */
async function createMainAppStandIns(pool: Pool): Promise<void> {
  for (const t of ['users', 'missions', 'trips', 'payments', 'withdrawals', 'notifications']) {
    await pool.query(`CREATE TABLE IF NOT EXISTS public.${t} (id SERIAL PRIMARY KEY, email TEXT)`);
  }
}

/**
 * Repart d'un schéma `survey` NEUF : bootstrap (rôles) puis migrations par le rôle migrateur, exactement comme en production.
 * Pose SURVEY_DATABASE_URL (rôle applicatif) et ferme l'ancien pool de l'application.
 */
export async function resetSurveyDatabase(): Promise<void> {
  const pool = adminPool();
  await assertConnectedToTestDatabase((sql) => pool.query(sql));
  await closeSurveyPool();
  await pool.query('DROP SCHEMA IF EXISTS survey CASCADE');
  await createMainAppStandIns(pool);
  await bootstrapSurvey({ masterUrl: process.env.TEST_DATABASE_URL as string, appPassword: APP_PASSWORD, migratorPassword: MIGRATOR_PASSWORD, erasureOperatorPassword: ERASURE_OPERATOR_PASSWORD, publisherOperatorPassword: PUBLISHER_OPERATOR_PASSWORD });
  await runSurveyMigrations({ migratorUrl: migratorUrl() });
  process.env.SURVEY_DATABASE_URL = appUrl();
}

/** Vide les données (pas la structure) : comptes, entretiens, journal, clés d'idempotence, compteurs du limiteur. */
export async function resetData(): Promise<void> {
  const pool = adminPool();
  await assertConnectedToTestDatabase((sql) => pool.query(sql));
  await pool.query(
    `TRUNCATE survey.accounts, survey.responses, survey.audit_log, survey.idempotency_keys, survey.rate_events, survey.erasure_log, survey.zones, survey.campaign_events, survey.campaign_quotas RESTART IDENTITY CASCADE`
  );
}

let app: Application | null = null;
// Chargé à la demande : les tests qui n'ont besoin que de la base (schéma, TLS) ne dépendent pas de l'application HTTP.
export const api = () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createSurveyApp } = require('../../src/survey/app') as typeof import('../../src/survey/app');
  return request((app ??= createSurveyApp()));
};

/** Publie le questionnaire V1 pour les tests (CI uniquement, base jetable) : via le compte de test, le rôle applicatif ne peut pas l'écrire. */
export const seed = (def = QUESTIONNAIRE_V1) => seedQuestionnaireUnchecked(adminPool(), def);

export async function closeAll(): Promise<void> {
  await closeSurveyPool();
  if (admin) {
    const a = admin;
    admin = null;
    await a.end();
  }
  app = null;
}
