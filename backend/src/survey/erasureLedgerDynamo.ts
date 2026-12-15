import { LedgerEntry, LedgerStore, DYNAMO_CONDITION, toDynamoItem, validateLedgerEntry } from './erasureLedger';

/**
 * Adaptateur de PRODUCTION du registre des effacements : table DynamoDB `sengp-survey-erasure-ledger` (voir docs/survey/infra/dynamodb-erasure-ledger.md).
 * Outil d'ADMINISTRATION uniquement (CLI d'effacement et de rejeu, poste d'opérateur) : jamais chargé par le service HTTP, qui n'écrit pas dans le registre.
 *
 *  - écriture CONDITIONNELLE (`attribute_not_exists(request_hmac)`) : un HMAC n'est inscrit qu'une fois (détection des doublons) ;
 *  - idempotente, y compris après une réponse perdue : si une écriture tentée échoue sur la condition, on relit l'élément (lecture fortement cohérente) ;
 *    s'il porte NOTRE `operation_id`, c'est notre tentative précédente qui a réussi → `written`, sinon → `duplicate` ;
 *  - reprises avec attente exponentielle et gigue sur les erreurs transitoires (limitation de débit, 5xx, réseau, délais) ; erreurs permanentes
 *    (droits, table absente, validation) : échec immédiat, sans reprise ;
 *  - lecture par `Scan` paginé, fortement cohérent, chaque élément validé strictement avant rejeu.
 *
 * Ne crée JAMAIS la table et ne configure aucun rôle IAM. Le SDK `aws-sdk` n'est chargé qu'à la demande (la CLI d'un poste d'administration) : il n'est
 * pas une dépendance d'exécution du service Survey ni de son image.
 */
export class LedgerError extends Error {
  constructor(message: string, public readonly retryable = false) {
    super(message);
  }
}

type AwsRequest<T> = { promise(): Promise<T> };
/** Sous-ensemble du client `AWS.DynamoDB` (SDK v2) utilisé ici : permet un client simulé dans les tests. */
export interface DynamoLike {
  putItem(p: { TableName: string; Item: Record<string, unknown>; ConditionExpression: string }): AwsRequest<unknown>;
  getItem(p: { TableName: string; Key: Record<string, unknown>; ConsistentRead: boolean }): AwsRequest<{ Item?: Record<string, { S?: string; N?: string }> }>;
  scan(p: { TableName: string; ConsistentRead: boolean; ExclusiveStartKey?: Record<string, unknown> }): AwsRequest<{
    Items?: Array<Record<string, { S?: string; N?: string }>>;
    LastEvaluatedKey?: Record<string, unknown>;
  }>;
}

export interface DynamoLedgerOptions {
  client: DynamoLike;
  tableName: string;
  /** Nombre maximal de tentatives par opération (défaut 5). */
  maxAttempts?: number;
  baseDelayMs?: number;
  /** Injectable pour les tests (attente) ; par défaut `setTimeout`. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable pour les tests (gigue) ; par défaut `Math.random`. */
  random?: () => number;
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

export class DynamoLedger implements LedgerStore {
  private readonly client: DynamoLike;
  private readonly table: string;
  private readonly maxAttempts: number;
  private readonly baseDelay: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  constructor(o: DynamoLedgerOptions) {
    if (!/^[A-Za-z0-9_.-]{3,255}$/.test(o.tableName)) throw new LedgerError('invalid DynamoDB table name');
    this.client = o.client;
    this.table = o.tableName;
    this.maxAttempts = Math.min(Math.max(o.maxAttempts ?? 5, 1), 10);
    this.baseDelay = o.baseDelayMs ?? 100;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = o.random ?? Math.random;
  }

  /** Exécute `op` avec reprises sur erreurs transitoires (attente exponentielle plafonnée, avec gigue). */
  private async withRetries<T>(op: () => Promise<T>): Promise<T> {
    let last: unknown;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        return await op();
      } catch (e) {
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

  async append(entry: LedgerEntry): Promise<'written' | 'duplicate'> {
    const valid = validateLedgerEntry(entry);
    try {
      await this.withRetries(() => this.client.putItem({ TableName: this.table, Item: toDynamoItem(valid), ConditionExpression: DYNAMO_CONDITION }).promise());
      return 'written';
    } catch (e) {
      // Condition non satisfaite (l'élément existe : doublon, OU notre tentative précédente a abouti sans que la réponse nous parvienne), ou erreur
      // transitoire persistante (résultat incertain) : on relit l'élément pour trancher. Toute autre erreur (droits, table absente…) est définitive.
      const code = (e as { code?: string })?.code;
      if (code !== 'ConditionalCheckFailedException' && !isTransientDynamoError(e)) throw DynamoLedger.wrap(e);
    }
    return this.resolveAfterConflict(valid);
  }

  /** Après un échec de la condition (ou une erreur définitive), relit l'élément pour décider « écrit par nous » ou « doublon ». */
  private async resolveAfterConflict(valid: LedgerEntry): Promise<'written' | 'duplicate'> {
    let got: { Item?: Record<string, { S?: string; N?: string }> };
    try {
      got = await this.withRetries(() => this.client.getItem({ TableName: this.table, Key: { request_hmac: { S: valid.request_hmac } }, ConsistentRead: true }).promise());
    } catch (e) {
      throw DynamoLedger.wrap(e);
    }
    if (!got.Item) throw new LedgerError('DynamoDB ledger write failed and the entry is absent');
    return got.Item.operation_id?.S === valid.operation_id ? 'written' : 'duplicate';
  }

  async readAll(): Promise<LedgerEntry[]> {
    const out: LedgerEntry[] = [];
    let key: Record<string, unknown> | undefined;
    do {
      let page: Awaited<ReturnType<ReturnType<DynamoLike['scan']>['promise']>>;
      try {
        page = await this.withRetries(() => this.client.scan({ TableName: this.table, ConsistentRead: true, ExclusiveStartKey: key }).promise());
      } catch (e) {
        throw DynamoLedger.wrap(e);
      }
      for (const it of page.Items ?? []) {
        out.push(validateLedgerEntry({
          v: Number(it.schema_version?.N), operation_id: it.operation_id?.S, request_hmac: it.request_hmac?.S, key_version: Number(it.key_version?.N),
          outcome: it.outcome?.S, erased_at: it.erased_at?.S,
        }));
      }
      key = page.LastEvaluatedKey;
    } while (key);
    return out;
  }
}

/** Crée le client SDK v2 à la demande (poste d'administration, identifiants de la chaîne par défaut). N'écrit rien et ne crée aucune ressource. */
export function createDynamoLedger(tableName: string, region = process.env.AWS_REGION || 'us-east-1'): DynamoLedger {
  let AWS: { DynamoDB: new (c: { region: string; maxRetries: number }) => DynamoLike };
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    AWS = require('aws-sdk');
  } catch {
    throw new LedgerError('the aws-sdk package is required for the DynamoDB ledger (administration workstation only)');
  }
  return new DynamoLedger({ client: new AWS.DynamoDB({ region, maxRetries: 0 }), tableName });
}
