/**
 * Commande : npm run survey:find-respondent -- --first-name <prénom> --last-name <nom> --from AAAA-MM-JJ --to AAAA-MM-JJ [--investigator <uuid>] [--zone <zone>]
 *
 * Recherche administrative LIMITÉE, pour la procédure « référence perdue » (aucune API publique de recherche par nom, e-mail ou téléphone).
 * À lancer seulement après réception de la demande par le canal officiel ET vérification d'identité. Affiche au plus 20 correspondances
 * (identifiant interne, date, compte enquêteur, zone approximative) : jamais de nom, de contact ni de réponse. Variable : SURVEY_ERASURE_DATABASE_URL.
 */
import { Client } from 'pg';
import dotenv from 'dotenv';
import { buildClientConfig, tlsOptionsFromEnv } from '../db';
import { findCandidates } from '../erasure';

dotenv.config();

const arg = (n: string): string | undefined => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

(async () => {
  const url = process.env.SURVEY_ERASURE_DATABASE_URL;
  const [firstName, lastName, from, to] = [arg('first-name'), arg('last-name'), arg('from'), arg('to')];
  if (!url || !firstName || !lastName || !from || !to) {
    console.error('Usage: npm run survey:find-respondent -- --first-name <p> --last-name <n> --from YYYY-MM-DD --to YYYY-MM-DD [--investigator <uuid>] [--zone <z>]');
    process.exit(1);
  }
  const client = new Client(buildClientConfig(url, tlsOptionsFromEnv()));
  await client.connect();
  try {
    const found = await findCandidates(client, { firstName, lastName, from, to, investigatorId: arg('investigator'), zone: arg('zone') });
    console.log(JSON.stringify({ matches: found.length, candidates: found }, null, 2));
    if (found.length === 0) console.log('Aucune correspondance : ne rien supprimer.');
    else if (found.length > 1) console.log('PLUSIEURS correspondances : ne rien supprimer avant clarification auprès du demandeur (voir la procédure).');
    else console.log('Une seule correspondance : vérifier avec le demandeur, puis survey:erase-respondent --response-id <id>.');
  } finally {
    await client.end();
  }
})().catch((e) => {
  console.error(`Search failed: ${e.message}`);
  process.exit(1);
});
