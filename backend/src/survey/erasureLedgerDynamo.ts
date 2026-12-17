import { LedgerEntry, LedgerStore, DYNAMO_CONDITION, toDynamoItem, validateLedgerEntry } from './erasureLedger';

/** Adaptateur DynamoDB réservé aux CLI administratives ; jamais importé par le serveur HTTP. */
export class LedgerError extends Error {
  constructor(message: string, public readonly retryable = false) { super(message); }
}

type AwsRequest<T> = { promise(): Promise<T> };
type Attribute = { S?: string; N?: string };
type Item = Record<string, Attribute>;
export interface DynamoLike {
  putItem(p: { TableName: string; Item: Record<string, unknown>; ConditionExpression: string }): AwsRequest<unknown>;
  getItem(p: { TableName: string; Key: Record<string, unknown>; ConsistentRead: boolean }): AwsRequest<{ Item?: Item }>;
  updateItem(p: {
    TableName: string; Key: Record<string, unknown>; UpdateExpression: string;
    ConditionExpression: string; ExpressionAttributeNames: Record<string, string>;
    ExpressionAttributeValues: Record<string, unknown>;
  }): AwsRequest<unknown>;
  scan(p: { TableName: string; ConsistentRead: boolean; ExclusiveStartKey?: Record<string, unknown> }): AwsRequest<{
    Items?: Item[]; LastEvaluatedKey?: Record<string, unknown>;
  }>;
}

export interface DynamoLedgerOptions {
  client: DynamoLike; tableName: string; maxAttempts?: number; baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>; random?: () => number;
}

const TRANSIENT_CODES = new Set([
  'ProvisionedThroughputExceededException', 'ThrottlingException', 'Throttling', 'RequestLimitExceeded', 'InternalServerError',
  'ServiceUnavailable', 'RequestTimeout', 'RequestTimeoutException', 'TimeoutError', 'NetworkingError', 'TransactionInProgressException',
  'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN',
]);

export function isTransientDynamoError(e: unknown): boolean {
  const x = e as { code?: string; retryable?: boolean; statusCode?: number };
  if (x?.code === 'ConditionalCheckFailedException') return false;
  if (typeof x?.code === 'string' && TRANSIENT_CODES.has(x.code)) return true;
  if (typeof x?.statusCode === 'number' && x.statusCode >= 500) return true;
  return x?.retryable === true;
}

function decodeItem(it: Item): LedgerEntry {
  return validateLedgerEntry({
    v: 1, operation_id: it.operation_id?.S, request_hmac: it.request_hmac?.S,
    key_version: Number(it.key_version?.N), status: it.status?.S,
    outcome: it.outcome?.S, rows_removed: it.rows_removed?.N === undefined ? undefined : Number(it.rows_removed.N),
    erased_at: it.erased_at?.S, applied_at: it.applied_at?.S,
  });
}

export class DynamoLedger implements LedgerStore {
  private readonly client: DynamoLike;
  private readonly table: string;
  private readonly maxAttempts: number;
  private readonly baseDelay: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  constructor(o: DynamoLedgerOptions) {
    if (!/^[A-Za-z0-9_.-]{3,255}$/.test(o.tableName)) throw new LedgerError('invalid DynamoDB table name');
    this.client = o.client; this.table = o.tableName;
    this.maxAttempts = Math.min(Math.max(o.maxAttempts ?? 5, 1), 10);
    this.baseDelay = o.baseDelayMs ?? 100;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = o.random ?? Math.random;
  }

  private async withRetries<T>(op: () => Promise<T>): Promise<T> {
    let last: unknown;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try { return await op(); }
      catch (e) {
        last = e;
        if (!isTransientDynamoError(e) || attempt === this.maxAttempts) break;
        await this.sleep(Math.min(this.baseDelay * 2 ** (attempt - 1), 5000) * (0.5 + this.random() / 2));
      }
    }
    throw last;
  }

  private static wrap(e: unknown): LedgerError {
    if (e instanceof LedgerError) return e;
    const code = (e as { code?: string })?.code;
    return new LedgerError(`DynamoDB ledger operation failed${code ? ` (${code})` : ''}`, isTransientDynamoError(e));
  }

  private async get(hmac: string): Promise<LedgerEntry | null> {
    try {
      const got = await this.withRetries(() => this.client.getItem({
        TableName: this.table, Key: { request_hmac: { S: hmac } }, ConsistentRead: true,
      }).promise());
      return got.Item ? decodeItem(got.Item) : null;
    } catch (e) { throw DynamoLedger.wrap(e); }
  }

  async begin(entry: LedgerEntry): Promise<LedgerEntry> {
    // Une nouvelle préparation ne doit jamais conserver le résultat d'une ancienne tentative.
    const base: Partial<LedgerEntry> = { ...entry };
    delete base.rows_removed;
    delete base.applied_at;
    const pending = validateLedgerEntry({ ...base, status: 'pending', outcome: 'pending' });
    try {
      await this.withRetries(() => this.client.putItem({ TableName: this.table, Item: toDynamoItem(pending), ConditionExpression: DYNAMO_CONDITION }).promise());
      return pending;
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (code !== 'ConditionalCheckFailedException' && !isTransientDynamoError(e)) throw DynamoLedger.wrap(e);
      const existing = await this.get(pending.request_hmac);
      if (!existing) throw new LedgerError('DynamoDB ledger prepare failed and the entry is absent', true);
      return existing;
    }
  }

  async markApplied(entry: LedgerEntry): Promise<void> {
    const applied = validateLedgerEntry({ ...entry, status: 'applied' });
    const monotonicCondition = applied.outcome === 'erased'
      ? '(#outcome = :erased AND (attribute_not_exists(#rows) OR #rows <= :rows) OR #outcome = :notFound)'
      : '(#outcome = :notFound AND (attribute_not_exists(#rows) OR #rows <= :rows))';
    try {
      await this.withRetries(() => this.client.updateItem({
        TableName: this.table,
        Key: { request_hmac: { S: applied.request_hmac } },
        UpdateExpression: 'SET #status = :applied, #outcome = :outcome, #rows = :rows, #applied = :appliedAt, #erased = :erasedAt, #version = :version',
        ConditionExpression: `operation_id = :operationId AND (attribute_not_exists(#status) OR #status = :pending OR (#status = :applied AND ${monotonicCondition}))`,
        ExpressionAttributeNames: { '#status': 'status', '#outcome': 'outcome', '#rows': 'rows_removed', '#applied': 'applied_at', '#erased': 'erased_at', '#version': 'schema_version' },
        ExpressionAttributeValues: {
          ':operationId': { S: applied.operation_id }, ':pending': { S: 'pending' }, ':applied': { S: 'applied' },
          ':outcome': { S: applied.outcome }, ':notFound': { S: 'not_found' },
          ...(applied.outcome === 'erased' ? { ':erased': { S: 'erased' } } : {}),
          ':rows': { N: String(applied.rows_removed ?? 0) },
          ':appliedAt': { S: applied.applied_at || new Date().toISOString() }, ':erasedAt': { S: applied.erased_at }, ':version': { N: '2' },
        },
      }).promise());
      return;
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (code !== 'ConditionalCheckFailedException' && !isTransientDynamoError(e)) throw DynamoLedger.wrap(e);
      const existing = await this.get(applied.request_hmac);
      if (existing && existing.operation_id === applied.operation_id && existing.status === 'applied' &&
          existing.outcome === applied.outcome && (existing.rows_removed ?? 0) === (applied.rows_removed ?? 0)) return;
      throw new LedgerError('DynamoDB ledger apply failed or operation id mismatched', isTransientDynamoError(e));
    }
  }

  async adoptOperationId(requestHmac: string, expectedOperationId: string, canonicalOperationId: string): Promise<void> {
    if (!/^[0-9a-f]{64}$/i.test(requestHmac) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(expectedOperationId) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(canonicalOperationId)) {
      throw new LedgerError('invalid ledger operation reconciliation');
    }
    try {
      await this.withRetries(() => this.client.updateItem({
        TableName: this.table,
        Key: { request_hmac: { S: requestHmac } },
        UpdateExpression: 'SET #operationId = :canonicalId',
        ConditionExpression: '#operationId = :expectedId AND #status = :pending',
        ExpressionAttributeNames: { '#operationId': 'operation_id', '#status': 'status' },
        ExpressionAttributeValues: {
          ':expectedId': { S: expectedOperationId }, ':canonicalId': { S: canonicalOperationId }, ':pending': { S: 'pending' },
        },
      }).promise());
      return;
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (code !== 'ConditionalCheckFailedException' && !isTransientDynamoError(e)) throw DynamoLedger.wrap(e);
      const existing = await this.get(requestHmac);
      // Un autre opérateur a pu effectuer la même réconciliation avant nous.
      if (existing && existing.operation_id === canonicalOperationId) return;
      throw new LedgerError('DynamoDB ledger operation reconciliation failed', isTransientDynamoError(e));
    }
  }

  async append(entry: LedgerEntry): Promise<'written' | 'duplicate'> {
    const valid = validateLedgerEntry({ ...entry, status: 'applied' });
    const canonical = await this.begin({ ...valid, status: 'pending', outcome: 'pending' });
    if (canonical.operation_id !== valid.operation_id) return 'duplicate';
    await this.markApplied(valid);
    return 'written';
  }

  async readAll(): Promise<LedgerEntry[]> {
    const out: LedgerEntry[] = [];
    let key: Record<string, unknown> | undefined;
    do {
      let page: Awaited<ReturnType<ReturnType<DynamoLike['scan']>['promise']>>;
      try { page = await this.withRetries(() => this.client.scan({ TableName: this.table, ConsistentRead: true, ExclusiveStartKey: key }).promise()); }
      catch (e) { throw DynamoLedger.wrap(e); }
      for (const item of page.Items ?? []) out.push(decodeItem(item));
      key = page.LastEvaluatedKey;
    } while (key);
    return out;
  }
}

/**
 * Adaptateur du kit AWS SDK v3 (`@aws-sdk/client-dynamodb`, dépendance de DÉVELOPPEMENT : poste d'administration uniquement, absente de l'image du service) vers l'interface
 * `DynamoLike` utilisée par le registre. Les erreurs v3 (`name`, `$retryable`, `$metadata.httpStatusCode`) sont ramenées aux champs attendus (`code`, `statusCode`, `retryable`).
 * Les nouvelles tentatives restent celles du registre (le SDK n'en fait aucune : `maxAttempts: 1`).
 */
interface V3Client { send(command: unknown): Promise<unknown>; }
interface V3Commands {
  PutItemCommand: new (i: unknown) => unknown; GetItemCommand: new (i: unknown) => unknown;
  UpdateItemCommand: new (i: unknown) => unknown; ScanCommand: new (i: unknown) => unknown;
}

export function normalizeV3Error(e: unknown): unknown {
  const x = e as { name?: string; code?: string; $retryable?: unknown; $metadata?: { httpStatusCode?: number } } | null;
  if (x && typeof x === 'object') {
    if (!x.code && typeof x.name === 'string') x.code = x.name;
    const status = x.$metadata?.httpStatusCode;
    if (typeof status === 'number') (x as { statusCode?: number }).statusCode = status;
    if (x.$retryable) (x as { retryable?: boolean }).retryable = true;
  }
  return e;
}

export function dynamoLikeFromV3(client: V3Client, c: V3Commands): DynamoLike {
  const call = <T>(Cmd: new (i: unknown) => unknown, input: unknown): AwsRequest<T> => ({
    promise: async () => { try { return (await client.send(new Cmd(input))) as T; } catch (e) { throw normalizeV3Error(e); } },
  });
  return {
    putItem: (p) => call(c.PutItemCommand, p),
    getItem: (p) => call(c.GetItemCommand, p),
    updateItem: (p) => call(c.UpdateItemCommand, p),
    scan: (p) => call(c.ScanCommand, p),
  };
}

export function createDynamoLedger(tableName: string, region = process.env.AWS_REGION || 'us-east-1'): DynamoLedger {
  let sdk: { DynamoDBClient: new (c: { region: string; maxAttempts: number }) => V3Client } & V3Commands;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    sdk = require('@aws-sdk/client-dynamodb');
  } catch {
    throw new LedgerError('the @aws-sdk/client-dynamodb package is required for the DynamoDB ledger (administration workstation only)');
  }
  return new DynamoLedger({ client: dynamoLikeFromV3(new sdk.DynamoDBClient({ region, maxAttempts: 1 }), sdk), tableName });
}
