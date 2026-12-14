/**
 * Commande : npm run survey:seed-questionnaire   (étape G9 UNIQUEMENT)
 * Publie la version 1 du questionnaire (et sa campagne) dans le schéma survey. Idempotent.
 *
 * Garde-fous : refuse de s'exécuter sans SURVEY_CONFIRM_PUBLISH_V1=legal-consent-validated (consentement V1 validé juridiquement ET procédure
 * d'effacement opérationnelle). Utilise SURVEY_MIGRATOR_DATABASE_URL sous `SET ROLE survey_owner` : le rôle applicatif ne peut pas écrire les questionnaires.
 */
import { Pool } from 'pg';
import dotenv from 'dotenv';
import { buildClientConfig, tlsOptionsFromEnv } from '../db';
import { seedQuestionnaire } from '../questionnaire/seed';

dotenv.config();

(async () => {
  if (process.env.SURVEY_CONFIRM_PUBLISH_V1 !== 'legal-consent-validated') {
    console.error('Refused: the V1 questionnaire may only be published after the legal validation of the consent and an operational erasure procedure.');
    console.error('Set SURVEY_CONFIRM_PUBLISH_V1=legal-consent-validated once both conditions are met (runbook G9).');
    process.exit(1);
  }
  const url = process.env.SURVEY_MIGRATOR_DATABASE_URL;
  if (!url) {
    console.error('SURVEY_MIGRATOR_DATABASE_URL is required.');
    process.exit(1);
  }
  const pool = new Pool({ ...buildClientConfig(url, tlsOptionsFromEnv()), max: 1, options: '-c role=survey_owner -c search_path=survey' });
  try {
    const r = await seedQuestionnaire(pool);
    console.log(r.created ? `Questionnaire v${r.version} published.` : `Questionnaire v${r.version} already published (unchanged).`);
  } finally {
    await pool.end();
  }
})().catch((e) => {
  console.error(`Seeding failed: ${e.message}`);
  process.exit(1);
});
