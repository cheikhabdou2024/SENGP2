/** Désactive le compte publisher après l'étape G4c ou G9. */
import dotenv from 'dotenv';
import { disablePublisherOperator } from '../migrate';
dotenv.config();
(async () => {
  const url = process.env.SURVEY_MASTER_DATABASE_URL;
  if (!url) { console.error('SURVEY_MASTER_DATABASE_URL is required.'); process.exit(1); }
  await disablePublisherOperator(url);
  console.log('survey_publisher_operator disabled (NOLOGIN).');
})().catch((e) => { console.error(`Could not disable publisher operator: ${e.message}`); process.exit(1); });
