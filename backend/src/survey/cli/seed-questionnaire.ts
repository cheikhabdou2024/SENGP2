/**
 * Commande : npm run survey:seed-questionnaire   (étape G9 UNIQUEMENT)
 * Publie la version 1 du questionnaire (et sa campagne) dans le schéma survey. Idempotent.
 *
 * Garde-fous : refuse de s'exécuter sans clé d'effacement valide (SURVEY_ERASURE_HMAC_KEY), sans registre désigné (--ledger-table ou --ledger-file)
 * et sans SURVEY_CONFIRM_PUBLISH_V1=legal-consent-validated (consentement V1 validé juridiquement ET procédure
 * d'effacement opérationnelle). Utilise SURVEY_PUBLISHER_DATABASE_URL sous `SET ROLE survey_owner` : le migrateur a déjà été désactivé après G4d.
 */
import { Pool } from 'pg';
import dotenv from 'dotenv';
import { buildClientConfig, tlsOptionsFromEnv } from '../db';
import { PublicationBlockedError, QUESTIONNAIRE_V1, seedQuestionnaire } from '../questionnaire/seed';
import { openLedger } from './ledgerArg';
import { publicationPrerequisitesMissing } from '../collection';

dotenv.config();

(async () => {
  // Prérequis (clé d'effacement valide, confirmation juridique, registre désigné) : contrôlés AVANT toute connexion ou écriture, et de nouveau
  // par seedQuestionnaire lui-même.
  const ledger = (() => { try { return openLedger(); } catch { return null; } })();
  const pre = publicationPrerequisitesMissing(process.env, ledger !== null);
  if (pre.length) {
    console.error('Refused: the V1 questionnaire (and its campaign) may only be published and activated once the collection prerequisites are met:');
    for (const m of pre) console.error(' - ' + m);
    console.error('Legal validation of the consent and an operational, tested erasure procedure are required first (runbook G9).');
    process.exit(1);
  }
  const url = process.env.SURVEY_PUBLISHER_DATABASE_URL;
  if (!url) {
    console.error('SURVEY_PUBLISHER_DATABASE_URL is required.');
    process.exit(1);
  }
  const pool = new Pool({ ...buildClientConfig(url, tlsOptionsFromEnv()), max: 1, options: '-c role=survey_owner -c search_path=survey' });
  try {
    const r = await seedQuestionnaire(pool, QUESTIONNAIRE_V1, { env: process.env, ledgerConfigured: ledger !== null });
    console.log(r.created ? `Questionnaire v${r.version} published.` : `Questionnaire v${r.version} already published (unchanged).`);
  } catch (e) {
    if (e instanceof PublicationBlockedError) {
      console.error(e.message);
      process.exit(1);
    }
    throw e;
  } finally {
    await pool.end();
  }
})().catch((e) => {
  console.error(`Seeding failed: ${e.message}`);
  process.exit(1);
});
