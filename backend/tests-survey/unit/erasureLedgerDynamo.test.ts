import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { LedgerEntry, FileLedger, LedgerStore, toDynamoItem } from '../../src/survey/erasureLedger';
import { DynamoLedger, DynamoLike, LedgerError, isTransientDynamoError } from '../../src/survey/erasureLedgerDynamo';

/** Client DynamoDB SIMULÉ en mémoire (comportement de PutItem conditionnel, GetItem, Scan paginé) : aucune table AWS, aucun réseau. */
type Item = Record<string, { S?: string; N?: string }>;
class FakeDynamo implements DynamoLike {
  items = new Map<string, Item>();
  calls: Array<{ op: string; params: any }> = [];
  failures: Array<{ op: string; err: Error & { code?: string; statusCode?: number } } | { op: string; lose?: boolean }> = [];
  pageSize = 2;
  private nextFailure(op: string) {
    const i = this.failures.findIndex((f) => f.op === op);
    return i >= 0 ? this.failures.splice(i, 1)[0] : undefined;
  }
  putItem(p: any) {
    this.calls.push({ op: 'put', params: p });
    return {
      promise: async () => {
        const f = this.nextFailure('put') as any;
        if (f?.err) throw f.err;
        const key = p.Item.request_hmac.S as string;
        if (p.ConditionExpression === 'attribute_not_exists(request_hmac)' && this.items.has(key)) throw Object.assign(new Error('cond'), { code: 'ConditionalCheckFailedException' });
        this.items.set(key, structuredClone(p.Item)); // copie : l'UpdateItem simulé ne doit pas muter les paramètres déjà enregistrés dans `calls`
        if (f?.lose) throw Object.assign(new Error('timeout after write'), { code: 'TimeoutError' }); // l'écriture a abouti, la réponse est perdue
        return {};
      },
    };
  }
  getItem(p: any) {
    this.calls.push({ op: 'get', params: p });
    return { promise: async () => { const f = this.nextFailure('get') as any; if (f?.err) throw f.err; return { Item: this.items.get(p.Key.request_hmac.S) }; } };
  }
  updateItem(p: any) {
    this.calls.push({ op: 'update', params: p });
    return {
      promise: async () => {
        const f = this.nextFailure('update') as any;
        if (f?.err) throw f.err;
        const key = p.Key.request_hmac.S as string;
        const item = this.items.get(key);
        const values = p.ExpressionAttributeValues;
        const names = p.ExpressionAttributeNames;
        if (p.UpdateExpression === 'SET #operationId = :canonicalId') {
          if (!item || item[names['#operationId']]?.S !== values[':expectedId']?.S || item[names['#status']]?.S !== values[':pending']?.S) {
            throw Object.assign(new Error('cond'), { code: 'ConditionalCheckFailedException' });
          }
          item[names['#operationId']] = values[':canonicalId'];
        } else {
          const status = item?.status?.S;
          const currentOutcome = item?.outcome?.S;
          const currentRows = Number(item?.rows_removed?.N || 0);
          const nextOutcome = values[':outcome']?.S;
          const nextRows = Number(values[':rows']?.N || 0);
          const monotonicApplied = status === 'applied' && (
            (currentOutcome === nextOutcome && nextRows >= currentRows) ||
            (currentOutcome === 'not_found' && nextOutcome === 'erased')
          );
          if (!item || item.operation_id?.S !== values[':operationId']?.S ||
              !(status === undefined || status === 'pending' || monotonicApplied)) {
            throw Object.assign(new Error('cond'), { code: 'ConditionalCheckFailedException' });
          }
          for (const [name, value] of [
            ['#status', ':applied'], ['#outcome', ':outcome'], ['#rows', ':rows'],
            ['#applied', ':appliedAt'], ['#erased', ':erasedAt'], ['#version', ':version'],
          ]) item[names[name]] = values[value];
        }
        if (f?.lose) throw Object.assign(new Error('timeout after update'), { code: 'TimeoutError' });
        return {};
      },
    };
  }
  scan(p: any) {
    this.calls.push({ op: 'scan', params: p });
    return {
      promise: async () => {
        const f = this.nextFailure('scan') as any;
        if (f?.err) throw f.err;
        const all = [...this.items.values()];
        const start = p.ExclusiveStartKey ? Number(p.ExclusiveStartKey.offset) : 0;
        const slice = all.slice(start, start + this.pageSize);
        return { Items: slice, LastEvaluatedKey: start + this.pageSize < all.length ? { offset: start + this.pageSize } : undefined };
      },
    };
  }
}
const err = (code: string, statusCode?: number) => Object.assign(new Error(code), { code, statusCode });
const entry = (o: Partial<LedgerEntry> = {}): LedgerEntry => ({ v: 1, operation_id: crypto.randomUUID(), request_hmac: crypto.randomBytes(32).toString('hex'), key_version: 1, status: 'applied', outcome: 'erased', rows_removed: 0, erased_at: new Date().toISOString(), applied_at: new Date().toISOString(), ...o });
const make = (d: FakeDynamo, o: Partial<ConstructorParameters<typeof DynamoLedger>[0]> = {}) => new DynamoLedger({ client: d, tableName: 'sengp-survey-erasure-ledger', sleep: async () => undefined, random: () => 0.5, ...o });

describe('adaptateur DynamoDB du registre (client simulé)', () => {
  it('écriture conditionnelle : première inscription « written », doublon « duplicate », une seule écriture effective', async () => {
    const d = new FakeDynamo();
    const l = make(d);
    const e = entry();
    expect(await l.append(e)).toBe('written');
    expect(await l.append({ ...e, operation_id: crypto.randomUUID() })).toBe('duplicate');
    expect(d.items.size).toBe(1);
    const pending = { ...e, status: 'pending' as const, outcome: 'pending' as const, rows_removed: undefined, applied_at: undefined };
    expect(d.calls[0].params).toMatchObject({ TableName: 'sengp-survey-erasure-ledger', ConditionExpression: 'attribute_not_exists(request_hmac)', Item: toDynamoItem(pending) });
  });

  it('idempotence : rejouer la même entrée (même operation_id) après un succès renvoie « written », sans second élément', async () => {
    const d = new FakeDynamo();
    const l = make(d);
    const e = entry();
    expect(await l.append(e)).toBe('written');
    expect(await l.append(e)).toBe('written'); // notre propre inscription précédente est reconnue
    expect(d.items.size).toBe(1);
  });

  it('réponse perdue après une écriture réussie : la reprise rencontre la condition, relit l\'élément et conclut « written »', async () => {
    const d = new FakeDynamo();
    d.failures.push({ op: 'put', lose: true });
    const e = entry();
    expect(await make(d).append(e)).toBe('written');
    expect(d.items.size).toBe(1);
    expect(d.calls.map((c) => c.op)).toEqual(['put', 'put', 'get', 'update']);
  });

  it('erreurs transitoires : reprises avec attente exponentielle croissante, puis succès', async () => {
    const d = new FakeDynamo();
    d.failures.push({ op: 'put', err: err('ProvisionedThroughputExceededException') }, { op: 'put', err: err('ThrottlingException') }, { op: 'put', err: err('InternalServerError', 500) });
    const waits: number[] = [];
    const l = make(d, { sleep: async (ms) => void waits.push(ms), baseDelayMs: 100, random: () => 1 });
    expect(await l.append(entry())).toBe('written');
    expect(d.calls.filter((c) => c.op === 'put')).toHaveLength(4);
    expect(waits).toHaveLength(3);
    expect(waits[1]).toBeGreaterThan(waits[0]);
    expect(waits[2]).toBeGreaterThan(waits[1]);
  });

  it('erreur transitoire persistante : échec explicite et retryable après le nombre maximal de tentatives, SANS écriture supposée', async () => {
    const d = new FakeDynamo();
    for (let i = 0; i < 20; i++) d.failures.push({ op: 'put', err: err('ServiceUnavailable', 503) }, { op: 'get', err: err('ServiceUnavailable', 503) });
    const l = make(d, { maxAttempts: 3 });
    await expect(l.append(entry())).rejects.toMatchObject({ name: 'Error', retryable: true });
    expect(d.calls.filter((c) => c.op === 'put')).toHaveLength(3);
    expect(d.items.size).toBe(0);
  });

  it('PENDING avant mutation puis UpdateItem conditionnel vers APPLIED', async () => {
    const d = new FakeDynamo();
    const l = make(d);
    const pending = { ...entry(), status: 'pending' as const, outcome: 'pending' as const, rows_removed: undefined, applied_at: undefined };
    const prepared = await l.begin(pending);
    expect(prepared).toMatchObject({ status: 'pending', outcome: 'pending' });
    expect(d.items.get(prepared.request_hmac)?.status?.S).toBe('pending');
    expect(d.calls[0].op).toBe('put');
    const applied = { ...prepared, status: 'applied' as const, outcome: 'erased' as const, rows_removed: 4, applied_at: new Date().toISOString() };
    await l.markApplied(applied);
    expect(d.items.get(prepared.request_hmac)).toMatchObject({ status: { S: 'applied' }, outcome: { S: 'erased' }, rows_removed: { N: '4' }, schema_version: { N: '2' } });
    expect(d.calls.at(-1)?.op).toBe('update');
    expect(d.calls.at(-1)?.params.ConditionExpression).toContain('operation_id = :operationId');
    await expect(l.markApplied({ ...applied, outcome: 'not_found', rows_removed: 0 })).rejects.toBeInstanceOf(LedgerError);
    expect(d.items.get(prepared.request_hmac)).toMatchObject({ outcome: { S: 'erased' }, rows_removed: { N: '4' } });
  });

  it('UpdateItem : une réponse perdue après la transition APPLIED est reconnue par lecture cohérente', async () => {
    const d = new FakeDynamo();
    const l = make(d, { maxAttempts: 1 });
    const pending = { ...entry(), status: 'pending' as const, outcome: 'pending' as const, rows_removed: undefined, applied_at: undefined };
    const prepared = await l.begin(pending);
    const applied = { ...prepared, status: 'applied' as const, outcome: 'erased' as const, rows_removed: 2, applied_at: new Date().toISOString() };
    d.failures.push({ op: 'update', lose: true });
    await expect(l.markApplied(applied)).resolves.toBeUndefined();
    expect(d.items.get(prepared.request_hmac)?.status?.S).toBe('applied');
    expect(d.calls.map((c) => c.op)).toEqual(['put', 'update', 'get']);
  });

  it("réconcilie un PENDING avec l'operation_id canonique déjà écrit dans le journal RDS historique", async () => {
    const d = new FakeDynamo();
    const l = make(d);
    const pending = { ...entry(), status: 'pending' as const, outcome: 'pending' as const, rows_removed: undefined, applied_at: undefined };
    const prepared = await l.begin(pending);
    const canonical = crypto.randomUUID();
    await l.adoptOperationId(prepared.request_hmac, prepared.operation_id, canonical);
    expect(d.items.get(prepared.request_hmac)?.operation_id?.S).toBe(canonical);
    await l.adoptOperationId(prepared.request_hmac, prepared.operation_id, canonical); // idempotent après concurrence
    await expect(l.adoptOperationId(prepared.request_hmac, prepared.operation_id, crypto.randomUUID())).rejects.toBeInstanceOf(LedgerError);
  });

  it('erreurs permanentes (droits, table absente, validation) : échec immédiat, aucune reprise, aucun contenu sensible dans le message', async () => {
    for (const code of ['AccessDeniedException', 'ResourceNotFoundException', 'ValidationException', 'UnrecognizedClientException']) {
      const d = new FakeDynamo();
      d.failures.push({ op: 'put', err: err(code, 400) });
      const e = entry();
      const p = make(d).append(e);
      await expect(p).rejects.toBeInstanceOf(LedgerError);
      await p.catch((x) => {
        expect(x.message).toContain(code);
        expect(x.message).not.toContain(e.request_hmac);
        expect(x.retryable).toBe(false);
      });
      expect(d.calls.filter((c) => c.op === 'put')).toHaveLength(1);
    }
  });

  it('refuse une entrée invalide avant tout appel réseau', async () => {
    const d = new FakeDynamo();
    await expect(make(d).append({ ...entry(), request_hmac: 'nope' })).rejects.toThrow(/invalid ledger entry/);
    expect(d.calls).toHaveLength(0);
  });

  it('lecture : Scan paginé et fortement cohérent, éléments validés ; un élément corrompu fait échouer la lecture (aucun rejeu à moitié)', async () => {
    const d = new FakeDynamo();
    const es = [entry(), entry({ key_version: 2, outcome: 'not_found' }), entry(), entry(), entry()];
    const l = make(d);
    for (const e of es) await l.append(e);
    const all = await l.readAll();
    expect(all).toHaveLength(5);
    expect(all.map((x) => x.request_hmac).sort()).toEqual(es.map((x) => x.request_hmac).sort());
    expect(all.find((x) => x.outcome === 'not_found')!.key_version).toBe(2);
    expect(d.calls.filter((c) => c.op === 'scan')).toHaveLength(3);
    expect(d.calls.filter((c) => c.op === 'scan').every((c) => c.params.ConsistentRead === true)).toBe(true);
    d.items.set('bad', { request_hmac: { S: 'bad' }, outcome: { S: 'erased' } });
    await expect(l.readAll()).rejects.toThrow(/invalid ledger entry/);
  });

  it('reprise pendant la lecture (limitation) : reprend sans doubler les éléments', async () => {
    const d = new FakeDynamo();
    const l = make(d);
    for (let i = 0; i < 3; i++) await l.append(entry());
    d.failures.push({ op: 'scan', err: err('ThrottlingException') });
    expect(await l.readAll()).toHaveLength(3);
  });

  it('nom de table invalide refusé ; classification des erreurs transitoires', () => {
    expect(() => new DynamoLedger({ client: new FakeDynamo(), tableName: 'a b' })).toThrow(/table name/);
    expect(isTransientDynamoError(err('ThrottlingException'))).toBe(true);
    expect(isTransientDynamoError(err('X', 502))).toBe(true);
    expect(isTransientDynamoError(err('ConditionalCheckFailedException'))).toBe(false);
    expect(isTransientDynamoError(err('AccessDeniedException', 400))).toBe(false);
  });
});

describe('compatibilité des adaptateurs : même contrat, mêmes résultats', () => {
  const stores = async (): Promise<Array<[string, LedgerStore]>> => [
    ['fichier', new FileLedger(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'survey-compat-')), 'l.jsonl'))],
    ['dynamodb simulé', make(new FakeDynamo())],
  ];
  it('doublon, idempotence, lecture : identiques', async () => {
    for (const [, s] of await stores()) {
      const e = entry();
      expect(await s.append(e)).toBe('written');
      expect(await s.append({ ...e, operation_id: crypto.randomUUID() })).toBe('duplicate');
      const other = entry({ key_version: 3 });
      expect(await s.append(other)).toBe('written');
      const read = (await s.readAll()).sort((a, b) => a.request_hmac.localeCompare(b.request_hmac));
      expect(read).toEqual([e, other].sort((a, b) => a.request_hmac.localeCompare(b.request_hmac)));
    }
  });
});

describe('choix du registre par les commandes d\'administration', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { openLedger } = require('../../src/survey/cli/ledgerArg') as typeof import('../../src/survey/cli/ledgerArg');
  it('exactement une destination : fichier ou table ; ni l\'une ni l\'autre, ou les deux : refus (null)', () => {
    expect(openLedger(['x', 'y'])).toBeNull();
    expect(openLedger(['--ledger-file', 'a.jsonl', '--ledger-table', 't'])).toBeNull();
    expect(openLedger(['--ledger-file', path.join(os.tmpdir(), 'a.jsonl')])).toBeInstanceOf(FileLedger);
  });
  it('--ledger-table construit l\'adaptateur DynamoDB sans appel réseau ni création de table', () => {
    const l = openLedger(['--ledger-table', 'sengp-survey-erasure-ledger']);
    expect(l).toBeInstanceOf(DynamoLedger);
  });
});
