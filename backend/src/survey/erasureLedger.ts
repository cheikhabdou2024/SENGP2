import fs from 'fs';

/**
 * Registre des effacements EXTERNE à la base (conçu pour DynamoDB `sengp-survey-erasure-ledger`, voir docs/survey/infra/dynamodb-erasure-ledger.md).
 * Il ne contient AUCUNE donnée personnelle : HMAC de la référence, version de la clé, identifiant d'opération, date et issue.
 * Il sert à REJOUER les effacements après la restauration d'une sauvegarde RDS, de façon idempotente.
 *
 * Cette version fournit le FORMAT des entrées, la détection des doublons et un adaptateur FICHIER (JSON Lines) utilisé par la CLI et les
 * tests locaux avec données synthétiques. L'écriture réelle dans DynamoDB n'est PAS implémentée ici : sa création, ses droits IAM et son
 * chiffrement exigent une autorisation AWS distincte, et aucune collecte réelle ne commence avant que le registre soit opérationnel.
 */
export interface LedgerEntry {
  v: 1;
  operation_id: string;
  /** HMAC-SHA-256 de la référence, en hexadécimal (64 caractères). Clé de détection des doublons. */
  request_hmac: string;
  key_version: number;
  outcome: 'erased' | 'not_found';
  /** Date ISO 8601. */
  erased_at: string;
}

const HEX64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateLedgerEntry(e: unknown): LedgerEntry {
  const x = e as Partial<LedgerEntry>;
  if (!x || x.v !== 1 || !HEX64.test(String(x.request_hmac)) || !UUID.test(String(x.operation_id)) ||
      !Number.isInteger(x.key_version) || (x.key_version as number) < 1 || (x.key_version as number) > 9999 ||
      (x.outcome !== 'erased' && x.outcome !== 'not_found') || Number.isNaN(Date.parse(String(x.erased_at)))) {
    throw new Error('invalid ledger entry');
  }
  // Seuls les champs prévus sont conservés : jamais de champ libre dans le registre.
  return { v: 1, operation_id: x.operation_id as string, request_hmac: x.request_hmac as string, key_version: x.key_version as number, outcome: x.outcome, erased_at: new Date(x.erased_at as string).toISOString() };
}

/** Correspondance avec un élément DynamoDB : clé de partition `request_hmac`, écriture conditionnelle `attribute_not_exists(request_hmac)`. */
export function toDynamoItem(e: LedgerEntry) {
  return {
    request_hmac: { S: e.request_hmac },
    key_version: { N: String(e.key_version) },
    operation_id: { S: e.operation_id },
    outcome: { S: e.outcome },
    erased_at: { S: e.erased_at },
    schema_version: { N: '1' },
  };
}
export const DYNAMO_CONDITION = 'attribute_not_exists(request_hmac)';

/** Contrat commun des adaptateurs de registre (fichier local, DynamoDB) : mêmes entrées, même détection des doublons. */
export interface LedgerStore {
  append(entry: LedgerEntry): Promise<'written' | 'duplicate'> | 'written' | 'duplicate';
  readAll(): Promise<LedgerEntry[]> | LedgerEntry[];
}

export class FileLedger implements LedgerStore {
  constructor(private readonly file: string) {}

  readAll(): LedgerEntry[] {
    return this.read();
  }

  read(): LedgerEntry[] {
    if (!fs.existsSync(this.file)) return [];
    return fs.readFileSync(this.file, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => validateLedgerEntry(JSON.parse(l)));
  }

  /** Ajoute l'entrée sauf si ce HMAC y figure déjà (détection des doublons, comme une écriture conditionnelle). */
  append(entry: LedgerEntry): 'written' | 'duplicate' {
    const valid = validateLedgerEntry(entry);
    if (this.read().some((x) => x.request_hmac === valid.request_hmac)) return 'duplicate';
    fs.appendFileSync(this.file, JSON.stringify(valid) + '\n', { mode: 0o600 });
    return 'written';
  }
}
