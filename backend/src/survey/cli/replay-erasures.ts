/**
 * Commande : npm run survey:replay-erasures -- --ledger-file <registre.jsonl>
 *
 * À lancer APRÈS la restauration d'une sauvegarde et AVANT de rouvrir les accès : rejoue le registre externe des effacements (HMAC et version
 * de clé seulement, jamais de référence). Idempotent. Variable : SURVEY_ERASURE_DATABASE_URL (jamais affichée).
 * (Le registre de production est la table DynamoDB `sengp-survey-erasure-ledger` : son export au format JSON Lines est rejoué ici.)
 */
import { Client } from 'pg';
import dotenv from 'dotenv';
import { buildClientConfig, tlsOptionsFromEnv } from '../db';
import { replayErasures } from '../erasure';
import { FileLedger } from '../erasureLedger';

dotenv.config();

(async () => {
  const i = process.argv.indexOf('--ledger-file');
  const file = i >= 0 ? process.argv[i + 1] : undefined;
  const url = process.env.SURVEY_ERASURE_DATABASE_URL;
  if (!file || !url) {
    console.error('Usage: npm run survey:replay-erasures -- --ledger-file <registry.jsonl>   (SURVEY_ERASURE_DATABASE_URL required)');
    process.exit(1);
  }
  const entries = new FileLedger(file).read();
  const client = new Client(buildClientConfig(url, tlsOptionsFromEnv()));
  await client.connect();
  try {
    const r = await replayErasures(client, entries);
    console.log(`${r.length} registry entries replayed; ${r.filter((x) => x.outcome === 'erased').length} had data to remove.`);
  } finally {
    await client.end();
  }
})().catch((e) => {
  console.error(`Replay failed: ${e.message}`);
  process.exit(1);
});
