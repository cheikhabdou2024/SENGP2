import { dynamoLikeFromV3, normalizeV3Error, isTransientDynamoError, DynamoLedger } from '../../src/survey/erasureLedgerDynamo';

// Les vraies classes de commande du SDK v3 (dépendance de développement) : on vérifie que les paramètres traversent tels quels, sans réseau.
// Le paquet est installé sur le poste d'administration (npm install --no-save @aws-sdk/client-dynamodb) : s'il est absent (CI), des classes de commande équivalentes le remplacent.
const fakeCommand = (name: string) => ({ [name]: class { constructor(public input: unknown) {} } })[name];
let sdk: Record<string, unknown>;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  sdk = require('@aws-sdk/client-dynamodb');
} catch {
  sdk = { PutItemCommand: fakeCommand('PutItemCommand'), GetItemCommand: fakeCommand('GetItemCommand'), UpdateItemCommand: fakeCommand('UpdateItemCommand'), ScanCommand: fakeCommand('ScanCommand') };
}

describe('adaptateur AWS SDK v3', () => {
  it('transmet chaque opération au client dans la commande correspondante, avec les mêmes paramètres', async () => {
    const sent: Array<{ name: string; input: unknown }> = [];
    const client = { send: async (cmd: { constructor: { name: string }; input: unknown }) => { sent.push({ name: cmd.constructor.name, input: cmd.input }); return { Item: undefined, Items: [] }; } };
    const d = dynamoLikeFromV3(client, sdk as never);
    await d.putItem({ TableName: 't', Item: { a: { S: 'x' } }, ConditionExpression: 'attribute_not_exists(a)' }).promise();
    await d.getItem({ TableName: 't', Key: { a: { S: 'x' } }, ConsistentRead: true }).promise();
    await d.updateItem({ TableName: 't', Key: { a: { S: 'x' } }, UpdateExpression: 'SET #s = :v', ConditionExpression: '#s = :p', ExpressionAttributeNames: { '#s': 's' }, ExpressionAttributeValues: { ':v': { S: '1' }, ':p': { S: '0' } } }).promise();
    await d.scan({ TableName: 't', ConsistentRead: true }).promise();
    expect(sent.map((s) => s.name)).toEqual(['PutItemCommand', 'GetItemCommand', 'UpdateItemCommand', 'ScanCommand']);
    expect(sent[0].input).toMatchObject({ TableName: 't', ConditionExpression: 'attribute_not_exists(a)' });
    expect(sent[2].input).toMatchObject({ UpdateExpression: 'SET #s = :v', ExpressionAttributeNames: { '#s': 's' } });
    expect(sent[3].input).toMatchObject({ ConsistentRead: true });
  });

  it('ramène les erreurs v3 au format attendu : une condition non remplie n\'est jamais « transitoire »', () => {
    const cond = normalizeV3Error(Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException', $metadata: { httpStatusCode: 400 } })) as { code?: string };
    expect(cond.code).toBe('ConditionalCheckFailedException');
    expect(isTransientDynamoError(cond)).toBe(false);
    const throttled = normalizeV3Error(Object.assign(new Error('x'), { name: 'ThrottlingException', $metadata: { httpStatusCode: 400 } }));
    expect(isTransientDynamoError(throttled)).toBe(true);
    const server = normalizeV3Error(Object.assign(new Error('x'), { name: 'SomethingElse', $metadata: { httpStatusCode: 503 } }));
    expect(isTransientDynamoError(server)).toBe(true);
    const retryable = normalizeV3Error(Object.assign(new Error('x'), { name: 'Odd', $retryable: { throttling: false } }));
    expect(isTransientDynamoError(retryable)).toBe(true);
    expect(isTransientDynamoError(normalizeV3Error(Object.assign(new Error('x'), { name: 'ValidationException', $metadata: { httpStatusCode: 400 } })))).toBe(false);
  });

  it('le registre fonctionne de bout en bout avec l\'adaptateur v3 (client simulé, condition non remplie → relecture)', async () => {
    const store = new Map<string, Record<string, unknown>>();
    const client = {
      send: async (cmd: { constructor: { name: string }; input: any }) => {
        const n = cmd.constructor.name;
        if (n === 'PutItemCommand') {
          const k = cmd.input.Item.request_hmac.S;
          if (store.has(k)) throw Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException', $metadata: { httpStatusCode: 400 } });
          store.set(k, cmd.input.Item); return {};
        }
        if (n === 'GetItemCommand') return { Item: store.get(cmd.input.Key.request_hmac.S) };
        return { Items: [...store.values()] };
      },
    };
    const ledger = new DynamoLedger({ client: dynamoLikeFromV3(client, sdk as never), tableName: 'sengp-test-ledger', sleep: async () => undefined });
    const h = 'a'.repeat(64);
    const entry = { v: 1 as const, operation_id: '5b8f6c3e-1d42-4e0a-9a57-0c1f2b3d4e5f', request_hmac: h, key_version: 1, status: 'pending' as const, outcome: 'pending' as const, rows_removed: 0, erased_at: new Date().toISOString() };
    const first = await ledger.begin(entry);
    const second = await ledger.begin({ ...entry, operation_id: '11111111-1111-4111-8111-111111111111' });
    expect(second.operation_id).toBe(first.operation_id); // la préparation existante est reprise
    expect((await ledger.readAll()).map((e) => e.request_hmac)).toEqual([h]);
  });
});
