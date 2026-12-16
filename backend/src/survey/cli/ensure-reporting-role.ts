/**
 * Commande : npm run survey:ensure-reporting-role   (compte maître RDS, avant la migration qui applique les droits de la phase 4)
 *
 * Crée le rôle de résultats `survey_reporting` (NOLOGIN, lecture seule) et le rend endossable par `survey_app` sans héritage de droits.
 * Idempotent ; ne modifie AUCUN mot de passe ni aucun autre rôle. Variable (jamais affichée) : SURVEY_MASTER_DATABASE_URL.
 */
import dotenv from 'dotenv';
import { ensureReportingRoleWithMaster } from '../migrate';

dotenv.config();

(async () => {
  const { SURVEY_MASTER_DATABASE_URL } = process.env;
  if (!SURVEY_MASTER_DATABASE_URL) {
    console.error('SURVEY_MASTER_DATABASE_URL is required.');
    process.exit(1);
  }
  await ensureReportingRoleWithMaster(SURVEY_MASTER_DATABASE_URL, (m) => console.log(`  ${m}`));
  console.log('Survey reporting role is ready.');
})().catch((e) => {
  console.error(`Survey reporting role setup failed: ${e.message}`);
  process.exit(1);
});
