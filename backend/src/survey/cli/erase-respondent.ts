/**
 * Commande : npm run survey:erase-respondent -- (--ref <référence> | --response-id <uuid>) --ledger-file <registre.jsonl> | --ledger-table <table DynamoDB>
 *
 * Procédure administrative CONTRÔLÉE (docs/survey/data-erasure-procedure.md) : à lancer seulement après vérification de l'identité du
 * demandeur (et, pour --response-id, après la recherche administrative `survey:find-respondent` et la vérification de la correspondance).
 * Variables (jamais affichées) : SURVEY_ERASURE_DATABASE_URL (compte de connexion membre de survey_erasure), SURVEY_ERASURE_HMAC_KEY,
 * SURVEY_ERASURE_HMAC_KEY_VERSION et SURVEY_ERASURE_HMAC_KEYS_RETIRED. L'inscription au registre externe est OBLIGATOIRE :
 * sans destination de registre, la commande refuse de supprimer ; si le registre est injoignable, elle s'arrête AVANT de supprimer
 * (lecture de contrôle), et après une suppression l'écriture du registre est réessayée par l'adaptateur (idempotente) ; si elle échoue quand même, l'entrée (HMAC seulement) est affichée pour inscription manuelle et le code de sortie est 3.
 */
import { Client } from 'pg';
import dotenv from 'dotenv';
import { buildClientConfig, tlsOptionsFromEnv } from '../db';
import { eraseByReference, eraseByResponseId, ledgerEntryOf } from '../erasure';
import { openLedger } from './ledgerArg';
import { requireErasureKeyring } from '../erasureKeys';

dotenv.config();

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

(async () => {
  const ref = arg('ref');
  const responseId = arg('response-id');
  const url = process.env.SURVEY_ERASURE_DATABASE_URL;
  const ledger = openLedger();
  if (!url || !ledger || (!ref && !responseId) || (ref && responseId)) {
    console.error('Usage: npm run survey:erase-respondent -- (--ref <reference> | --response-id <uuid>) (--ledger-file <file.jsonl> | --ledger-table <name>)   (SURVEY_ERASURE_DATABASE_URL required)');
    process.exit(1);
  }
  // Contrôle préalable : le registre doit être lisible AVANT toute suppression.
  await ledger.readAll();
  const client = new Client(buildClientConfig(url, tlsOptionsFromEnv()));
  await client.connect();
  try {
    const r = ref ? await eraseByReference(client, ref, requireErasureKeyring()) : await eraseByResponseId(client, responseId as string);
    if (r.requestHmacHex) {
      let status: string;
      try {
        status = await ledger.append(ledgerEntryOf(r));
      } catch {
        // Les données sont supprimées mais le registre est injoignable : l'entrée (HMAC seulement) est affichée pour inscription MANUELLE immédiate.
        console.log(JSON.stringify({ ...ledgerEntryOf(r), ledger: 'FAILED_RECORD_MANUALLY', rows_removed: r.rowsRemoved }));
        console.error('LEDGER WRITE FAILED after erasure: record the line above in the ledger now (it holds no personal data).');
        process.exit(3);
      }
      console.log(JSON.stringify({ ...ledgerEntryOf(r), ledger: status, rows_removed: r.rowsRemoved }));
    } else {
      console.log(JSON.stringify({ outcome: r.outcome, ledger: 'none' }));
    }
    process.exit(r.outcome === 'erased' ? 0 : 2);
  } finally {
    await client.end();
  }
})().catch((e) => {
  console.error(`Erasure failed: ${e.message}`);
  process.exit(1);
});
