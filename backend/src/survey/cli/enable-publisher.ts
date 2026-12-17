/** Active temporairement survey_publisher_operator pour une opération d'administration autorisée (G4c/G9). */
import dotenv from 'dotenv';
import { enablePublisherOperator } from '../migrate';
dotenv.config();
(async () => {
  const url = process.env.SURVEY_MASTER_DATABASE_URL;
  if (!url) { console.error('SURVEY_MASTER_DATABASE_URL is required.'); process.exit(1); }
  await enablePublisherOperator(url);
  console.log('survey_publisher_operator enabled (LOGIN). Disable it immediately after the authorized operation.');
})().catch((e) => { console.error(`Could not enable publisher operator: ${e.message}`); process.exit(1); });
