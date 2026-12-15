/**
 * Commande : npm run survey:bootstrap   (étape G4a, compte maître RDS, UNE fois)
 *
 * Crée les rôles métier et les comptes opérateurs séparés (survey_owner, survey_rate_owner, survey_erasure, survey_migrator, survey_app, survey_erasure_operator, survey_publisher_operator) et le schéma `survey`.
 * Variables (jamais affichées) : SURVEY_MASTER_DATABASE_URL, SURVEY_APP_PASSWORD, SURVEY_MIGRATOR_PASSWORD,
 * SURVEY_ERASURE_OPERATOR_PASSWORD et SURVEY_PUBLISHER_OPERATOR_PASSWORD (24 caractères minimum),
 * et facultativement SURVEY_MIGRATOR_VALID_UNTIL (ex. 2026-12-31).
 */
import dotenv from 'dotenv';
import { bootstrapSurvey } from '../migrate';

dotenv.config();

(async () => {
  const { SURVEY_MASTER_DATABASE_URL, SURVEY_APP_PASSWORD, SURVEY_MIGRATOR_PASSWORD, SURVEY_ERASURE_OPERATOR_PASSWORD, SURVEY_PUBLISHER_OPERATOR_PASSWORD, SURVEY_MIGRATOR_VALID_UNTIL } = process.env;
  if (!SURVEY_MASTER_DATABASE_URL || !SURVEY_APP_PASSWORD || !SURVEY_MIGRATOR_PASSWORD || !SURVEY_ERASURE_OPERATOR_PASSWORD || !SURVEY_PUBLISHER_OPERATOR_PASSWORD) {
    console.error('SURVEY_MASTER_DATABASE_URL, SURVEY_APP_PASSWORD, SURVEY_MIGRATOR_PASSWORD, SURVEY_ERASURE_OPERATOR_PASSWORD and SURVEY_PUBLISHER_OPERATOR_PASSWORD are required.');
    process.exit(1);
  }
  await bootstrapSurvey({
    masterUrl: SURVEY_MASTER_DATABASE_URL,
    appPassword: SURVEY_APP_PASSWORD,
    migratorPassword: SURVEY_MIGRATOR_PASSWORD,
    erasureOperatorPassword: SURVEY_ERASURE_OPERATOR_PASSWORD,
    publisherOperatorPassword: SURVEY_PUBLISHER_OPERATOR_PASSWORD,
    migratorValidUntil: SURVEY_MIGRATOR_VALID_UNTIL || undefined,
    log: (m) => console.log(`  ${m}`),
  });
  console.log('Survey roles and schema are ready.');
})().catch((e) => {
  console.error(`Survey bootstrap failed: ${e.message}`);
  process.exit(1);
});
