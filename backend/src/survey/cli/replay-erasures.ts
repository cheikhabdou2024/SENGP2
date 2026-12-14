/**
 * Commande : npm run survey:replay-erasures -- --file registre-effacements.jsonl
 *
 * À lancer APRÈS la restauration d'une sauvegarde et AVANT de rouvrir les accès : rejoue le registre des effacements (une ligne JSON par
 * demande, produite par survey:erase-respondent ; seulement des HMAC). Variable : SURVEY_ERASURE_DATABASE_URL (jamais affichée).
 */
import fs from 'fs';
import { Client } from 'pg';
import dotenv from 'dotenv';
import { buildClientConfig, tlsOptionsFromEnv } from '../db';
import { replayErasures } from '../erasure';

dotenv.config();

(async () => {
  const i = process.argv.indexOf('--file');
  const file = i >= 0 ? process.argv[i + 1] : undefined;
  const url = process.env.SURVEY_ERASURE_DATABASE_URL;
  if (!file || !url) {
    console.error('Usage: npm run survey:replay-erasures -- --file <registry.jsonl>   (SURVEY_ERASURE_DATABASE_URL required)');
    process.exit(1);
  }
  const hmacs = fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l).request_hmac as string);
  const client = new Client(buildClientConfig(url, tlsOptionsFromEnv()));
  await client.connect();
  try {
    const r = await replayErasures(client, [...new Set(hmacs)]);
    console.log(`${r.length} registry entries replayed; ${r.filter((x) => x.outcome === 'erased').length} had data to remove.`);
  } finally {
    await client.end();
  }
})().catch((e) => {
  console.error(`Replay failed: ${e.message}`);
  process.exit(1);
});
