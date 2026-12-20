import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DYNAMO_CONDITION, FileLedger, LedgerEntry, toDynamoItem, validateLedgerEntry } from '../../src/survey/erasureLedger';

const entry = (over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  v: 1, operation_id: crypto.randomUUID(), request_hmac: crypto.randomBytes(32).toString('hex'), key_version: 1, status: 'applied', outcome: 'erased', rows_removed: 0, erased_at: new Date().toISOString(), applied_at: new Date().toISOString(), ...over,
});
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'survey-ledger-')), 'ledger.jsonl');

describe('registre externe des effacements', () => {
  it('format strict : seuls les champs prévus, aucune donnée personnelle possible', () => {
    const e = entry();
    expect(Object.keys(validateLedgerEntry({ ...e, email: 'a@b.sn', first_name: 'Awa', ref: 'v1-xxxx' })).sort()).toEqual(['applied_at', 'erased_at', 'key_version', 'operation_id', 'outcome', 'request_hmac', 'rows_removed', 'status', 'v']);
    for (const bad of [{ request_hmac: 'zz' }, { operation_id: 'x' }, { key_version: 0 }, { key_version: 10000 }, { outcome: 'other' }, { erased_at: 'not a date' }, { v: 2 }]) {
      expect(() => validateLedgerEntry({ ...e, ...bad })).toThrow(/invalid ledger entry/);
    }
  });

  it('détection des doublons : un HMAC n\'est inscrit qu\'une fois (comme une écriture conditionnelle)', () => {
    const file = tmp();
    const l = new FileLedger(file);
    const a = entry();
    expect(l.append(a)).toBe('written');
    expect(l.append({ ...a, operation_id: crypto.randomUUID() })).toBe('duplicate');
    expect(l.append(entry())).toBe('written');
    expect(l.read()).toHaveLength(2);
    expect(fs.readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(2);
    expect(new FileLedger(tmp()).read()).toEqual([]);
  });

  it('élément DynamoDB : clé de partition = HMAC, version de clé, identifiant d\'opération, date, issue ; écriture conditionnelle', () => {
    const e = entry({ key_version: 3, outcome: 'not_found' });
    const item = toDynamoItem(e);
    expect(Object.keys(item).sort()).toEqual(['applied_at', 'erased_at', 'key_version', 'operation_id', 'outcome', 'request_hmac', 'rows_removed', 'schema_version', 'status']);
    expect(item.request_hmac).toEqual({ S: e.request_hmac });
    expect(item.key_version).toEqual({ N: '3' });
    expect(DYNAMO_CONDITION).toBe('attribute_not_exists(request_hmac)');
  });

  it('le fichier passe de PENDING à APPLIED et accepte un rejeu monotone après restauration', () => {
    const l = new FileLedger(tmp());
    const e = entry({ status: 'pending', outcome: 'pending', rows_removed: undefined, applied_at: undefined });
    const prepared = l.begin(e);
    expect(l.read()[0]).toMatchObject({ status: 'pending', outcome: 'pending' });
    const first = { ...prepared, status: 'applied' as const, outcome: 'not_found' as const, rows_removed: 0, applied_at: new Date().toISOString() };
    l.markApplied(first);
    expect(l.read()[0]).toMatchObject({ status: 'applied', outcome: 'not_found' });
    const replay = { ...first, outcome: 'erased' as const, rows_removed: 3 };
    l.markApplied(replay);
    expect(l.read()[0]).toMatchObject({ status: 'applied', outcome: 'erased', rows_removed: 3 });
    expect(() => l.markApplied({ ...replay, operation_id: crypto.randomUUID() })).toThrow(/operation id mismatch/);
  });

  it("adopte uniquement l'operation_id canonique d'une opération encore PENDING", () => {
    const l = new FileLedger(tmp());
    const prepared = l.begin(entry({ status: 'pending', outcome: 'pending', rows_removed: undefined, applied_at: undefined }));
    const canonical = crypto.randomUUID();
    l.adoptOperationId(prepared.request_hmac, prepared.operation_id, canonical);
    expect(l.read()[0].operation_id).toBe(canonical);
    l.adoptOperationId(prepared.request_hmac, prepared.operation_id, canonical);
    l.markApplied({ ...prepared, operation_id: canonical, status: 'applied', outcome: 'erased', rows_removed: 1 });
    expect(() => l.adoptOperationId(prepared.request_hmac, prepared.operation_id, crypto.randomUUID())).toThrow(/cannot adopt/);
  });

  it('un fichier de registre corrompu est refusé plutôt que rejoué à moitié', () => {
    const file = tmp();
    fs.writeFileSync(file, JSON.stringify(entry()) + '\n{"v":1,"request_hmac":"nope"}\n');
    expect(() => new FileLedger(file).read()).toThrow(/invalid ledger entry/);
  });
});
