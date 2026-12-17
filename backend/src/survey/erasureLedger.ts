import fs from 'fs';
import path from 'path';

/**
 * Registre externe des effacements. Une entrée est d'abord écrite en PENDING AVANT toute mutation RDS,
 * puis passe à APPLIED après le commit RDS. PENDING et APPLIED sont tous deux rejoués après restauration.
 * Le registre ne contient jamais de référence en clair, de nom, de contact ou d'identifiant de répondant.
 */
export interface LedgerEntry {
  v: 1;
  operation_id: string;
  request_hmac: string;
  key_version: number;
  status: 'pending' | 'applied';
  /** Pour une entrée legacy, status absent est normalisé à applied. */
  outcome: 'pending' | 'erased' | 'not_found';
  rows_removed?: number;
  /** Date de création de l'opération (champ legacy `erased_at`). */
  erased_at: string;
  applied_at?: string;
}

const HEX64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateLedgerEntry(e: unknown): LedgerEntry {
  const x = e as Partial<LedgerEntry>;
  const status = x?.status ?? (x?.outcome === 'pending' ? 'pending' : 'applied');
  if (!x || x.v !== 1 || !HEX64.test(String(x.request_hmac)) || !UUID.test(String(x.operation_id)) ||
      !Number.isInteger(x.key_version) || (x.key_version as number) < 1 || (x.key_version as number) > 9999 ||
      (status !== 'pending' && status !== 'applied') ||
      (status === 'pending' && x.outcome !== 'pending') ||
      (status === 'applied' && x.outcome !== 'erased' && x.outcome !== 'not_found') ||
      (x.rows_removed !== undefined && (!Number.isInteger(x.rows_removed) || x.rows_removed < 0)) ||
      Number.isNaN(Date.parse(String(x.erased_at))) ||
      (x.applied_at !== undefined && Number.isNaN(Date.parse(String(x.applied_at))))) {
    throw new Error('invalid ledger entry');
  }
  return {
    v: 1,
    operation_id: x.operation_id as string,
    request_hmac: x.request_hmac as string,
    key_version: x.key_version as number,
    status,
    outcome: x.outcome as LedgerEntry['outcome'],
    ...(x.rows_removed === undefined ? {} : { rows_removed: x.rows_removed }),
    erased_at: new Date(x.erased_at as string).toISOString(),
    ...(x.applied_at === undefined ? {} : { applied_at: new Date(x.applied_at).toISOString() }),
  };
}

/** Une opération par HMAC. La condition empêche deux opérateurs de créer deux opérations concurrentes. */
export function toDynamoItem(e: LedgerEntry) {
  const valid = validateLedgerEntry(e);
  return {
    request_hmac: { S: valid.request_hmac },
    key_version: { N: String(valid.key_version) },
    operation_id: { S: valid.operation_id },
    status: { S: valid.status },
    outcome: { S: valid.outcome },
    rows_removed: { N: String(valid.rows_removed ?? 0) },
    erased_at: { S: valid.erased_at },
    ...(valid.applied_at ? { applied_at: { S: valid.applied_at } } : {}),
    schema_version: { N: '2' },
  };
}
export const DYNAMO_CONDITION = 'attribute_not_exists(request_hmac)';

export interface LedgerStore {
  /** Crée ou retrouve l'opération canonique. Un même HMAC ne peut avoir qu'un seul operation_id. */
  begin(entry: LedgerEntry): Promise<LedgerEntry> | LedgerEntry;
  /** Rend l'entrée APPLIED après le commit RDS. Opération idempotente. */
  markApplied(entry: LedgerEntry): Promise<void> | void;
  /** Réconcilie une opération PENDING avec l'identifiant canonique déjà présent dans le journal RDS historique. */
  adoptOperationId(requestHmac: string, expectedOperationId: string, canonicalOperationId: string): Promise<void> | void;
  readAll(): Promise<LedgerEntry[]> | LedgerEntry[];
  /** Compatibilité pour les tests/outils qui écrivent une entrée déjà appliquée. */
  append(entry: LedgerEntry): Promise<'written' | 'duplicate'> | 'written' | 'duplicate';
}

function atomicReplace(file: string, entries: LedgerEntry[]): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, entries.map((e) => JSON.stringify(validateLedgerEntry(e))).join('\n') + (entries.length ? '\n' : ''), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  try {
    const dfd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch { /* Certains systèmes de fichiers ne permettent pas fsync sur un répertoire. */ }
}

export class FileLedger implements LedgerStore {
  constructor(private readonly file: string) {}

  readAll(): LedgerEntry[] { return this.read(); }

  read(): LedgerEntry[] {
    if (!fs.existsSync(this.file)) return [];
    return fs.readFileSync(this.file, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean)
      .map((l) => validateLedgerEntry(JSON.parse(l)));
  }

  begin(entry: LedgerEntry): LedgerEntry {
    // Une nouvelle préparation ne doit jamais conserver le résultat d'une ancienne tentative.
    const base: Partial<LedgerEntry> = { ...entry };
    delete base.rows_removed;
    delete base.applied_at;
    const pending = validateLedgerEntry({ ...base, status: 'pending', outcome: 'pending' });
    const existing = this.read().find((x) => x.request_hmac === pending.request_hmac);
    if (existing) return existing;
    const rows = this.read();
    rows.push(pending);
    atomicReplace(this.file, rows);
    return pending;
  }

  markApplied(entry: LedgerEntry): void {
    const applied = validateLedgerEntry({ ...entry, status: 'applied' });
    const rows = this.read();
    const index = rows.findIndex((x) => x.request_hmac === applied.request_hmac);
    if (index < 0) throw new Error('ledger operation was not prepared');
    if (rows[index].operation_id !== applied.operation_id) throw new Error('ledger operation id mismatch');
    if (rows[index].status === 'applied') {
      const current = rows[index];
      const isMonotonicReplay = (current.outcome === applied.outcome && (applied.rows_removed ?? 0) >= (current.rows_removed ?? 0)) ||
        (current.outcome === 'not_found' && applied.outcome === 'erased');
      if (!isMonotonicReplay) throw new Error('ledger operation result mismatch');
      if (current.outcome === applied.outcome && current.rows_removed === applied.rows_removed) return;
    }
    rows[index] = applied;
    atomicReplace(this.file, rows);
  }

  adoptOperationId(requestHmac: string, expectedOperationId: string, canonicalOperationId: string): void {
    const rows = this.read();
    const index = rows.findIndex((x) => x.request_hmac === requestHmac);
    if (index < 0) throw new Error('ledger operation was not prepared');
    const current = rows[index];
    if (current.operation_id === canonicalOperationId) return;
    if (current.status !== 'pending' || current.operation_id !== expectedOperationId) {
      throw new Error('ledger operation cannot adopt the canonical operation id');
    }
    rows[index] = validateLedgerEntry({ ...current, operation_id: canonicalOperationId });
    atomicReplace(this.file, rows);
  }

  append(entry: LedgerEntry): 'written' | 'duplicate' {
    const valid = validateLedgerEntry({ ...entry, status: 'applied' });
    const existing = this.read().find((x) => x.request_hmac === valid.request_hmac);
    if (existing && existing.operation_id !== valid.operation_id) return 'duplicate';
    if (!existing) {
      const rows = this.read();
      rows.push(valid);
      atomicReplace(this.file, rows);
    } else {
      this.markApplied(valid);
    }
    return 'written';
  }
}
