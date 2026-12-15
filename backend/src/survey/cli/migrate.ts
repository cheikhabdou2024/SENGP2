/**
 * Commande explicite : npm run survey:migrate   (étape G4b)
 *
 * Variable : SURVEY_MIGRATOR_DATABASE_URL (connexion temporaire de survey_migrator, jamais affichée). Chaque migration est exécutée sous
 * `SET ROLE survey_owner` (ou survey_rate_owner) ; les droits de survey_app sont ensuite appliqués depuis la matrice de référence.
 */
import dotenv from 'dotenv';
import { runSurveyMigrations } from '../migrate';

dotenv.config();

(async () => {
  const migratorUrl = process.env.SURVEY_MIGRATOR_DATABASE_URL;
  if (!migratorUrl) {
    console.error('SURVEY_MIGRATOR_DATABASE_URL is required.');
    process.exit(1);
  }
  const res = await runSurveyMigrations({ migratorUrl, log: (m) => console.log(`  ${m}`) });
  console.log(res.applied.length ? `Applied: ${res.applied.join(', ')}` : 'Schema already up to date.');
})().catch((e) => {
  console.error(`Survey migration failed: ${e.message}`);
  process.exit(1);
});
