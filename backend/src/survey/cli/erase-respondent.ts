/**
 * Commande : npm run survey:erase-respondent -- (--ref <référence> | --response-id <uuid>) --ledger-file <registre.jsonl>
 *
 * Procédure administrative CONTRÔLÉE (docs/survey/data-erasure-procedure.md) : à lancer seulement après vérification de l'identité du
 * demandeur (et, pour --response-id, après la recherche administrative `survey:find-respondent` et la vérification de la correspondance).
 * Variables (jamais affichées) : SURVEY_ERASURE_DATABASE_URL (compte de connexion membre de survey_erasure), SURVEY_ERASURE_HMAC_KEY,
 * SURVEY_ERASURE_HMAC_KEY_VERSION et SURVEY_ERASURE_HMAC_KEYS_RETIRED. L'inscription au registre externe est OBLIGATOIRE :
 * sans --ledger-file, la commande refuse de supprimer.
 */
import { Client } from 'pg';
import dotenv from 'dotenv';
import { buildClientConfig, tlsOptionsFromEnv } from '../db';
import { eraseByReference, eraseByResponseId, ledgerEntryOf } from '../erasure';
import { FileLedger } from '../erasureLedger';
import { requireErasureKeyring } from '../erasureKeys';

dotenv.config();

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

(async () => {
  const ref = arg('ref');
  const responseId = arg('response-id');
  const ledgerFile = arg('ledger-file');
  const url = process.env.SURVEY_ERASURE_DATABASE_URL;
  if (!url || !ledgerFile || (!ref && !responseId) || (ref && responseId)) {
    console.error('Usage: npm run survey:erase-respondent -- (--ref <reference> | --response-id <uuid>) --ledger-file <file.jsonl>   (SURVEY_ERASURE_DATABASE_URL required)');
    process.exit(1);
  }
  const client = new Client(buildClientConfig(url, tlsOptionsFromEnv()));
  await client.connect();
  try {
    const r = ref ? await eraseByReference(client, ref, requireErasureKeyring()) : await eraseByResponseId(client, responseId as string);
    if (r.requestHmacHex) {
      const status = new FileLedger(ledgerFile).append(ledgerEntryOf(r));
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
