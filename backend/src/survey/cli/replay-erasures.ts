/**
 * Commande : npm run survey:replay-erasures -- --ledger-file <registre.jsonl> | --ledger-table <table DynamoDB>
 *
 * À lancer APRÈS la restauration d'une sauvegarde et AVANT de rouvrir les accès : rejoue le registre externe des effacements (HMAC et version
 * de clé seulement, jamais de référence). Idempotent. Variable : SURVEY_ERASURE_DATABASE_URL (jamais affichée).
 * (Registre de production : table DynamoDB `sengp-survey-erasure-ledger` via --ledger-table, ou son export JSON Lines via --ledger-file.)
 */
import { Client } from 'pg';
import dotenv from 'dotenv';
import { buildClientConfig, tlsOptionsFromEnv } from '../db';
import { eraseByHmac, ErasureResult, ledgerEntryOf } from '../erasure';
import { openLedger } from './ledgerArg';

dotenv.config();

(async () => {
  const ledger = openLedger();
  const url = process.env.SURVEY_ERASURE_DATABASE_URL;
  if (!ledger || !url) {
    console.error('Usage: npm run survey:replay-erasures -- (--ledger-file <registry.jsonl> | --ledger-table <name>)   (SURVEY_ERASURE_DATABASE_URL required)');
    process.exit(1);
  }
  const entries = await ledger.readAll();
  const client = new Client(buildClientConfig(url, tlsOptionsFromEnv()));
  await client.connect();
  try {
    // Rejoue chaque entrée avec son operation_id canonique, puis marque APPLIED.
    // C'est essentiel lorsqu'un crash a eu lieu après le commit RDS mais avant markApplied().
    const r: ErasureResult[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      if (seen.has(entry.request_hmac)) continue;
      seen.add(entry.request_hmac);
      const result = await eraseByHmac(
        client, Buffer.from(entry.request_hmac, 'hex'), entry.key_version, entry.operation_id, true
      );
      if (result.operationId !== entry.operation_id) {
        await ledger.adoptOperationId(entry.request_hmac, entry.operation_id, result.operationId);
      }
      await ledger.markApplied(ledgerEntryOf(result));
      r.push(result);
    }
    console.log(`${r.length} registry entries replayed; ${r.filter((x) => x.outcome === 'erased').length} had data to remove.`);
  } finally {
    await client.end();
  }
})().catch((e) => {
  console.error(`Replay failed: ${e.message}`);
  process.exit(1);
});
