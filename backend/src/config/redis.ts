import { createClient } from 'redis';
import dotenv from 'dotenv';
import logger from '../utils/logger';

dotenv.config();

/**
 * Redis est OPTIONNEL : aucune fonctionnalité métier ne l'utilise aujourd'hui.
 * - `REDIS_HOST` absent  -> aucun client n'est créé, aucune connexion n'est tentée.
 * - `REDIS_HOST` défini  -> une seule tentative de connexion, bornée par `REDIS_CONNECT_TIMEOUT_MS`.
 * - Indisponible         -> un événement `redis_unavailable` est journalisé et le démarrage continue.
 * Aucune reconnexion automatique : à étudier le jour où une fonctionnalité utilisera réellement Redis.
 */

export const DEFAULT_REDIS_CONNECT_TIMEOUT_MS = 2000;

const LOGGABLE_ERROR_CODES = ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET'] as const;

/** Valeur absente, non numérique ou <= 0 : retour à la valeur par défaut. */
export function resolveConnectTimeoutMs(raw: string | undefined): number {
  if (raw === undefined || !/^\s*\d+\s*$/.test(raw)) return DEFAULT_REDIS_CONNECT_TIMEOUT_MS;
  const value = parseInt(raw, 10);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_REDIS_CONNECT_TIMEOUT_MS;
}

/** Réduit une erreur à un code d'une liste fermée : jamais de message, d'hôte ni de secret dans les journaux. */
export function toLoggableErrorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && (LOGGABLE_ERROR_CODES as readonly string[]).includes(code)) {
    return code;
  }
  // node-redis signale l'expiration du délai par une ConnectionTimeoutError sans code réseau.
  if ((err as { name?: unknown } | null)?.name === 'ConnectionTimeoutError') return 'ETIMEDOUT';
  return 'UNKNOWN';
}

function resolvePort(raw: string | undefined): number {
  const port = parseInt(raw || '', 10);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 6379;
}

function resolveDatabase(raw: string | undefined): number {
  const db = parseInt(raw || '', 10);
  return Number.isInteger(db) && db >= 0 ? db : 0;
}

/**
 * Tente la connexion à Redis si `REDIS_HOST` est défini. Ne lève jamais pour une indisponibilité normale
 * et renvoie `true` uniquement si la connexion est établie.
 */
export async function connectRedis(): Promise<boolean> {
  const host = (process.env.REDIS_HOST || '').trim();
  if (!host) {
    logger.info('redis_disabled', { event: 'redis_disabled', reason: 'REDIS_HOST not set' });
    return false;
  }

  // Une coupure APRÈS une connexion réussie arrive ici ; pendant la tentative initiale, c'est le `catch`
  // ci-dessous qui journalise (un seul événement par incident). Sans écouteur, l'événement `error`
  // ferait tomber le processus.
  let connected = false;
  let lossLogged = false;

  let client: ReturnType<typeof createClient> | undefined;
  try {
    client = createClient({
      socket: {
        host,
        port: resolvePort(process.env.REDIS_PORT),
        connectTimeout: resolveConnectTimeoutMs(process.env.REDIS_CONNECT_TIMEOUT_MS),
        reconnectStrategy: false,
      },
      password: process.env.REDIS_PASSWORD || undefined,
      database: resolveDatabase(process.env.REDIS_DB),
    });
    client.on('error', (err) => {
      if (!connected || lossLogged) return;
      lossLogged = true;
      logger.warn('redis_connection_lost', { event: 'redis_connection_lost', code: toLoggableErrorCode(err) });
    });

    await client.connect();
    connected = true;
    logger.info('redis_connected', { event: 'redis_connected' });
    return true;
  } catch (err) {
    logger.warn('redis_unavailable', { event: 'redis_unavailable', code: toLoggableErrorCode(err) });
    try {
      await client?.disconnect();
    } catch {
      // Le client est déjà fermé : rien à faire.
    }
    return false;
  }
}
