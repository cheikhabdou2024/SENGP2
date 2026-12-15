import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Pool, PoolConfig, ClientConfig } from 'pg';
import { log } from './log';

/**
 * Accès PostgreSQL de Survey : pool DÉDIÉ, rôle `survey_app`, TLS vérifié strictement en production.
 *
 *  - la connexion se fait par le NOM DNS de l'instance RDS, jamais par son adresse IP ;
 *  - le certificat est vérifié (`rejectUnauthorized: true`, nom d'hôte compris) contre le bundle CA RDS versionné,
 *    dont l'empreinte SHA-256 est contrôlée au démarrage ;
 *  - en production, `sslmode=disable|allow|prefer|no-verify|require` ou tout paramètre qui contournerait la vérification est refusé ;
 *  - l'URL est décomposée ici : aucun paramètre libre de la chaîne de connexion (host=, sslrootcert=, options=…) n'atteint `pg`.
 */
export const RDS_CA_BUNDLE_FILE = 'rds-global-bundle.pem';
/** Empreinte SHA-256 du bundle CA RDS officiel versionné dans backend/certs (vérifiée par test et au démarrage en production). */
export const RDS_CA_BUNDLE_SHA256 = '90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b';

export class DbConfigError extends Error {}

export interface ParsedDbUrl {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  sslmode: string | null;
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const ALLOWED_PARAMS = new Set(['sslmode', 'connect_timeout', 'application_name']);

export function parseDatabaseUrl(raw: string): ParsedDbUrl {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new DbConfigError('database URL is not a valid URL');
  }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') throw new DbConfigError('database URL must use postgres://');
  for (const k of u.searchParams.keys()) {
    if (!ALLOWED_PARAMS.has(k)) throw new DbConfigError(`database URL parameter "${k}" is not allowed`);
  }
  const database = decodeURIComponent(u.pathname.replace(/^\//, ''));
  if (!u.hostname || !database || !u.username) throw new DbConfigError('database URL must contain host, user and database');
  return {
    host: u.hostname.replace(/^\[|\]$/g, ''),
    port: u.port ? parseInt(u.port, 10) : 5432,
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database,
    sslmode: u.searchParams.get('sslmode'),
  };
}

export function isIpAddress(host: string): boolean {
  return IPV4.test(host) || host.includes(':');
}

export function defaultCaPath(): string {
  // src/survey -> backend/certs ; dist/survey -> backend/certs (deux niveaux au-dessus dans les deux cas).
  return path.resolve(__dirname, '..', '..', 'certs', RDS_CA_BUNDLE_FILE);
}

export interface TlsOptions {
  production: boolean;
  /** Fichier CA ; hors production seulement (tests TLS avec une CA de test). */
  caFile?: string;
}

/**
 * Construit la configuration de connexion. Lève DbConfigError à la moindre non-conformité en production.
 * Hors production : TLS vérifié si `sslmode=verify-full` (avec `caFile`), sinon aucune exigence (base locale de test).
 */
export function buildClientConfig(rawUrl: string, tls: TlsOptions): ClientConfig {
  const p = parseDatabaseUrl(rawUrl);
  const cfg: ClientConfig = { host: p.host, port: p.port, user: p.user, password: p.password, database: p.database };
  if (tls.production) {
    if (p.sslmode !== null && p.sslmode !== 'verify-full') {
      throw new DbConfigError('in production the database connection must verify the server certificate (sslmode=verify-full)');
    }
    if (isIpAddress(p.host)) throw new DbConfigError('in production the database host must be a DNS name, not an IP address');
    if (tls.caFile) throw new DbConfigError('a custom CA file is not allowed in production');
    const file = defaultCaPath();
    if (!fs.existsSync(file)) throw new DbConfigError('the RDS CA bundle is missing');
    const bytes = fs.readFileSync(file);
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== RDS_CA_BUNDLE_SHA256) {
      throw new DbConfigError('the RDS CA bundle does not match its pinned SHA-256');
    }
    cfg.ssl = { ca: bytes.toString('utf8'), rejectUnauthorized: true, servername: p.host };
    return cfg;
  }
  if (p.sslmode === 'verify-full') {
    if (!tls.caFile) throw new DbConfigError('sslmode=verify-full requires a CA file');
    cfg.ssl = { ca: fs.readFileSync(tls.caFile, 'utf8'), rejectUnauthorized: true, servername: p.host };
  } else if (p.sslmode && !['disable', 'allow', 'prefer', 'require', 'no-verify'].includes(p.sslmode)) {
    throw new DbConfigError('unsupported sslmode');
  }
  return cfg;
}

export function tlsOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): TlsOptions {
  const production = env.NODE_ENV === 'production';
  return { production, caFile: production ? undefined : env.SURVEY_DB_CA_FILE || undefined };
}

let pool: Pool | null = null;

export function getSurveyPool(): Pool {
  if (pool) return pool;
  const url = process.env.SURVEY_DATABASE_URL;
  if (!url) throw new DbConfigError('SURVEY_DATABASE_URL is not set');
  const base = buildClientConfig(url, tlsOptionsFromEnv());
  const config: PoolConfig = {
    ...base,
    max: parseInt(process.env.SURVEY_DB_POOL_MAX || '5', 10),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    statement_timeout: 15000,
    idle_in_transaction_session_timeout: 15000,
    application_name: 'sengp-survey',
    // Filet de sécurité en plus du rôle : toute requête non qualifiée vise le schéma survey.
    options: process.env.SURVEY_DB_ROLE === 'survey_owner'
      ? '-c role=survey_owner -c search_path=survey'
      : '-c search_path=survey',
  };
  pool = new Pool(config);
  pool.on('error', () => log.error({ event: 'db_pool_error', error_category: 'db_unavailable' }));
  return pool;
}

export async function closeSurveyPool(): Promise<void> {
  if (!pool) return;
  const p = pool;
  pool = null;
  await p.end();
}
