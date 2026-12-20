/**
 * Commande : npm run survey:reset-formation   (ENVIRONNEMENT DE FORMATION UNIQUEMENT)
 * Vide toutes les données de l'environnement de formation pour repartir d'un état propre avant une session. Refuse de s'exécuter si
 * SURVEY_ENV n'est pas « formation » ou si la base ne porte pas « formation » dans son nom : jamais utilisable sur la production.
 * Variables : SURVEY_ENV=formation, SURVEY_MASTER_DATABASE_URL. Le questionnaire et la campagne sont à republier ensuite (survey:seed-questionnaire).
 */
import { Client } from 'pg';
import dotenv from 'dotenv';
import { buildClientConfig, tlsOptionsFromEnv } from '../db';
import { databaseNameOf, surveyEnvironment } from '../environment';
import { ROLE_OWNER, ROLE_RATE_OWNER } from '../config';

dotenv.config();

(async () => {
  const url = process.env.SURVEY_MASTER_DATABASE_URL;
  if (!url) { console.error('SURVEY_MASTER_DATABASE_URL is required.'); process.exit(1); }
  if (surveyEnvironment() !== 'formation' || !/formation/i.test(databaseNameOf(url))) {
    console.error('Refused: this command only runs on the formation environment (SURVEY_ENV=formation and a database whose name contains "formation").');
    process.exit(1);
  }
  const client = new Client(buildClientConfig(url, tlsOptionsFromEnv()));
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${ROLE_OWNER}`);
    await client.query(
      `TRUNCATE survey.accounts, survey.campaigns, survey.questionnaires, survey.responses, survey.answers, survey.respondent_identity, survey.respondent_contacts,
                survey.audit_log, survey.idempotency_keys, survey.erasure_log, survey.zones, survey.campaign_assignments, survey.campaign_quotas, survey.campaign_events
       RESTART IDENTITY CASCADE`
    );
    await client.query(`RESET ROLE`);
    await client.query(`SET LOCAL ROLE ${ROLE_RATE_OWNER}`);
    await client.query(`TRUNCATE survey.rate_events, survey.rate_state`);
    await client.query('COMMIT');
    console.log('Formation data cleared. Re-run survey:seed-questionnaire, then the formation seed script.');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await client.end();
  }
})().catch((e) => { console.error(`Reset failed: ${(e as Error).message}`); process.exit(1); });
