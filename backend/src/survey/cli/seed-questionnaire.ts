/**
 * Commande : npm run survey:seed-questionnaire
 * Publie la version 1 du questionnaire (et sa campagne) dans le schéma survey. Idempotent.
 * Utilise SURVEY_DATABASE_URL (rôle restreint). Une version déjà publiée ne peut pas être modifiée.
 */
import dotenv from 'dotenv';
import { closeSurveyPool, getSurveyPool } from '../db';
import { seedQuestionnaire } from '../questionnaire/seed';

dotenv.config();

(async () => {
  if (!process.env.SURVEY_DATABASE_URL) {
    console.error('SURVEY_DATABASE_URL is required.');
    process.exit(1);
  }
  const r = await seedQuestionnaire(getSurveyPool());
  console.log(r.created ? `Questionnaire v${r.version} published.` : `Questionnaire v${r.version} already published (unchanged).`);
  await closeSurveyPool();
})().catch((e) => {
  console.error(`Seeding failed: ${e.message}`);
  process.exit(1);
});
