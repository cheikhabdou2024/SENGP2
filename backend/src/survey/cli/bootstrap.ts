/**
 * Commande : npm run survey:bootstrap   (étape G4a, compte maître RDS, UNE fois)
 *
 * Crée les cinq rôles (survey_owner, survey_rate_owner, survey_migrator, survey_app, survey_erasure) et le schéma `survey`.
 * Variables (jamais affichées) : SURVEY_MASTER_DATABASE_URL, SURVEY_APP_PASSWORD, SURVEY_MIGRATOR_PASSWORD (24 caractères minimum),
 * et facultativement SURVEY_MIGRATOR_VALID_UNTIL (ex. 2026-12-31).
 */
import dotenv from 'dotenv';
import { bootstrapSurvey } from '../migrate';

dotenv.config();

(async () => {
  const { SURVEY_MASTER_DATABASE_URL, SURVEY_APP_PASSWORD, SURVEY_MIGRATOR_PASSWORD, SURVEY_MIGRATOR_VALID_UNTIL } = process.env;
  if (!SURVEY_MASTER_DATABASE_URL || !SURVEY_APP_PASSWORD || !SURVEY_MIGRATOR_PASSWORD) {
    console.error('SURVEY_MASTER_DATABASE_URL, SURVEY_APP_PASSWORD and SURVEY_MIGRATOR_PASSWORD are required.');
    process.exit(1);
  }
  await bootstrapSurvey({
    masterUrl: SURVEY_MASTER_DATABASE_URL,
    appPassword: SURVEY_APP_PASSWORD,
    migratorPassword: SURVEY_MIGRATOR_PASSWORD,
    migratorValidUntil: SURVEY_MIGRATOR_VALID_UNTIL || undefined,
    log: (m) => console.log(`  ${m}`),
  });
  console.log('Survey roles and schema are ready.');
})().catch((e) => {
  console.error(`Survey bootstrap failed: ${e.message}`);
  process.exit(1);
});
