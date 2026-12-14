/**
 * Commande : npm run survey:erase-respondent -- --ref <référence d'effacement>
 *
 * Procédure administrative CONTRÔLÉE (voir docs/survey/data-erasure-procedure.md) : à lancer seulement après vérification de l'identité du
 * demandeur. Variables : SURVEY_ERASURE_DATABASE_URL (compte de connexion membre de survey_erasure, p. ex. survey_migrator ; jamais
 * affichée) et SURVEY_JWT_SECRET (pour calculer le HMAC de la référence). Affiche UNE ligne de registre à conserver hors de la base.
 */
import { Client } from 'pg';
import dotenv from 'dotenv';
import { buildClientConfig, tlsOptionsFromEnv } from '../db';
import { eraseByReference } from '../erasure';

dotenv.config();

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

(async () => {
  const ref = arg('ref');
  const url = process.env.SURVEY_ERASURE_DATABASE_URL;
  const secret = process.env.SURVEY_JWT_SECRET;
  if (!ref || !url || !secret) {
    console.error('Usage: npm run survey:erase-respondent -- --ref <reference>   (SURVEY_ERASURE_DATABASE_URL and SURVEY_JWT_SECRET required)');
    process.exit(1);
  }
  const client = new Client(buildClientConfig(url, tlsOptionsFromEnv()));
  await client.connect();
  try {
    const r = await eraseByReference(client, ref, secret);
    console.log(JSON.stringify({ v: 1, request_hmac: r.requestHmacHex, outcome: r.outcome, rows_removed: r.rowsRemoved, at: new Date().toISOString() }));
    process.exit(r.outcome === 'erased' ? 0 : 2);
  } finally {
    await client.end();
  }
})().catch((e) => {
  console.error(`Erasure failed: ${e.message}`);
  process.exit(1);
});
