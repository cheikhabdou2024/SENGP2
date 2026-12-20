/** Commande : npm run survey:disable-migrator   (étape G4d) : passe survey_migrator en NOLOGIN. Variable : SURVEY_MASTER_DATABASE_URL. */
import dotenv from 'dotenv';
import { disableMigrator } from '../migrate';

dotenv.config();

(async () => {
  if (!process.env.SURVEY_MASTER_DATABASE_URL) {
    console.error('SURVEY_MASTER_DATABASE_URL is required.');
    process.exit(1);
  }
  await disableMigrator(process.env.SURVEY_MASTER_DATABASE_URL);
  console.log('survey_migrator is now NOLOGIN.');
})().catch((e) => {
  console.error(`Failed: ${e.message}`);
  process.exit(1);
});
