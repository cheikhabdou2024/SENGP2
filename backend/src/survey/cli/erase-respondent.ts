/**
 * Commande : npm run survey:erase-respondent -- (--ref <référence> | --response-id <uuid>) --ledger-file <file.jsonl> | --ledger-table <table DynamoDB>
 * Le registre PENDING est écrit AVANT toute suppression RDS. Après commit RDS, l'entrée est passée à APPLIED.
 * En cas de panne à n'importe quel moment, une entrée PENDING ou APPLIED permet le rejeu avant la réouverture des accès.
 */
import { Client } from 'pg';
import dotenv from 'dotenv';
import { buildClientConfig, tlsOptionsFromEnv } from '../db';
import { eraseByHmac, erasureTargetFromReference, ledgerEntryOf, pendingLedgerEntry, resolveErasureTargetByResponseId } from '../erasure';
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

  // Contrôle préalable : le registre doit être lisible avant toute mutation, puis la cible est résolue sans suppression.
  await ledger.readAll();
  const client = new Client(buildClientConfig(url, tlsOptionsFromEnv()));
  await client.connect();
  try {
    const target = ref
      ? erasureTargetFromReference(ref, requireErasureKeyring())
      : await resolveErasureTargetByResponseId(client, responseId as string);
    if (!target) {
      console.log(JSON.stringify({ outcome: 'not_found', ledger: 'not_required' }));
      process.exitCode = 2;
      return;
    }

    // Si un opérateur précédent a déjà préparé cette cible, on reprend son operation_id canonique.
    const prepared = await ledger.begin(pendingLedgerEntry(target.requestHmacHex, target.keyVersion));
    const result = await eraseByHmac(
      client, Buffer.from(target.requestHmacHex, 'hex'), target.keyVersion,
      prepared.operation_id
    );
    const applied = ledgerEntryOf(result);
    try {
      // Compatibilité de transition : un ancien journal RDS peut déjà contenir un operation_id
      // canonique alors qu'aucune entrée DynamoDB n'avait été écrite après la suppression.
      if (result.operationId !== prepared.operation_id) {
        await ledger.adoptOperationId(target.requestHmacHex, prepared.operation_id, result.operationId);
      }
      await ledger.markApplied(applied);
    } catch {
      // L'effacement RDS est déjà validé, mais le registre reste PENDING : le rejeu le réparera. Ne jamais prétendre que tout est terminé.
      console.error(JSON.stringify({ operation_id: result.operationId, request_hmac: result.requestHmacHex, ledger: 'PENDING_RECOVERY_REQUIRED' }));
      process.exitCode = 3;
      return;
    }
    console.log(JSON.stringify({ ...applied, rows_removed: result.rowsRemoved }));
    process.exitCode = result.outcome === 'erased' ? 0 : 2;
  } finally {
    await client.end();
  }
})().catch((e) => {
  console.error(`Erasure failed before confirmed completion: ${e.message}`);
  process.exitCode = 1;
});
