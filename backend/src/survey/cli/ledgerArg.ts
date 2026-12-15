import { FileLedger, LedgerStore } from '../erasureLedger';
import { createDynamoLedger } from '../erasureLedgerDynamo';

/**
 * Destination du registre des effacements pour les CLI d'administration : EXACTEMENT une des deux options.
 *   --ledger-file <registre.jsonl>   adaptateur fichier (essais locaux, données synthétiques, export pour rejeu)
 *   --ledger-table <nom>             table DynamoDB (production : sengp-survey-erasure-ledger) ; région AWS_REGION, identifiants de la chaîne par défaut
 * Aucune table n'est créée par ces commandes.
 */
export function openLedger(argv: string[] = process.argv): LedgerStore | null {
  const get = (n: string) => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const file = get('ledger-file');
  const table = get('ledger-table');
  if ((file && table) || (!file && !table)) return null;
  return file ? new FileLedger(file) : createDynamoLedger(table as string);
}
