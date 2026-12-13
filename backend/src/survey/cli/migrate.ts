/**
 * Commande explicite : npm run survey:migrate
 *
 * Variables :
 *  - SURVEY_ADMIN_DATABASE_URL : connexion d'un rôle propriétaire (sinon DATABASE_URL). Jamais affichée.
 *  - SURVEY_DB_PASSWORD        : mot de passe à donner au rôle restreint `survey_app` (création ou rotation).
 */
import dotenv from 'dotenv';
import { runSurveyMigrations } from '../migrate';

dotenv.config();

(async () => {
  const adminUrl = process.env.SURVEY_ADMIN_DATABASE_URL || process.env.DATABASE_URL;
  if (!adminUrl) {
    console.error('SURVEY_ADMIN_DATABASE_URL (or DATABASE_URL) is required.');
    process.exit(1);
  }
  const via = process.env.SURVEY_ADMIN_DATABASE_URL ? 'SURVEY_ADMIN_DATABASE_URL' : 'DATABASE_URL';
  console.log(`Survey migration using ${via}`);
  const res = await runSurveyMigrations({
    adminUrl,
    appPassword: process.env.SURVEY_DB_PASSWORD || undefined,
    log: (m) => console.log(`  ${m}`),
  });
  console.log(res.applied.length ? `Applied: ${res.applied.join(', ')}` : 'Schema already up to date.');
  console.log(res.roleConfigured ? 'Restricted role is configured.' : 'Restricted role NOT configured (set SURVEY_DB_PASSWORD).');
})().catch((e) => {
  console.error(`Survey migration failed: ${e.message}`);
  process.exit(1);
});
