import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DYNAMO_CONDITION, FileLedger, LedgerEntry, toDynamoItem, validateLedgerEntry } from '../../src/survey/erasureLedger';

const entry = (over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  v: 1, operation_id: crypto.randomUUID(), request_hmac: crypto.randomBytes(32).toString('hex'), key_version: 1, outcome: 'erased', erased_at: new Date().toISOString(), ...over,
});
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'survey-ledger-')), 'ledger.jsonl');

describe('registre externe des effacements', () => {
  it('format strict : seuls les champs prévus, aucune donnée personnelle possible', () => {
    const e = entry();
    expect(Object.keys(validateLedgerEntry({ ...e, email: 'a@b.sn', first_name: 'Awa', ref: 'v1-xxxx' })).sort()).toEqual(['erased_at', 'key_version', 'operation_id', 'outcome', 'request_hmac', 'v']);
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
    expect(Object.keys(item).sort()).toEqual(['erased_at', 'key_version', 'operation_id', 'outcome', 'request_hmac', 'schema_version']);
    expect(item.request_hmac).toEqual({ S: e.request_hmac });
    expect(item.key_version).toEqual({ N: '3' });
    expect(DYNAMO_CONDITION).toBe('attribute_not_exists(request_hmac)');
  });

  it('un fichier de registre corrompu est refusé plutôt que rejoué à moitié', () => {
    const file = tmp();
    fs.writeFileSync(file, JSON.stringify(entry()) + '\n{"v":1,"request_hmac":"nope"}\n');
    expect(() => new FileLedger(file).read()).toThrow(/invalid ledger entry/);
  });
});
