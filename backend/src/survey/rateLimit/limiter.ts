import crypto from 'crypto';
import { Pool } from 'pg';
import { getSurveyPool } from '../db';
import { hmacKey, normalizeEmail, normalizeIp } from './keys';

/**
 * Limiteur Survey : appelle les fonctions SQL SECURITY DEFINER de la migration 007. Le rôle applicatif n'a aucun accès direct
 * à la table des événements. Toute erreur de stockage se traduit par `LimiterUnavailable` : les routes métier échouent FERMÉES (503).
 */
export class LimiterUnavailable extends Error {}

export interface LoginReservation {
  requestId: string;
  ipKey: Buffer;
  accountKey: Buffer;
  /** Couple (e-mail, adresse) : le blocage de 5 échecs porte sur ce couple ; `accountKey` n'est plus que le plafond global (migration 017). */
  pairKey: Buffer;
}

export type ReserveOutcome =
  | { allowed: true; reservation: LoginReservation; counts: { ipTotal: number; ipFailure: number; accountFailure: number } }
  | { allowed: false; retryAfterSeconds: number; bucket: string };

type Db = Pick<Pool, 'query'>;

export async function reserveLogin(secret: string, rawIp: string | undefined, email: string, db: Db = getSurveyPool()): Promise<ReserveOutcome> {
  const reservation: LoginReservation = {
    requestId: crypto.randomUUID(),
    ipKey: hmacKey(secret, 'ip', normalizeIp(rawIp)),
    accountKey: hmacKey(secret, 'email', normalizeEmail(email)),
    pairKey: hmacKey(secret, 'account', `${normalizeEmail(email)}|${normalizeIp(rawIp)}`),
  };
  try {
    const r = await db.query(
      'SELECT * FROM survey.rate_reserve_login($1, $2, $3, $4)',
      [reservation.requestId, reservation.ipKey, reservation.accountKey, reservation.pairKey]
    );
    const row = r.rows[0];
    if (!row.allowed) return { allowed: false, retryAfterSeconds: row.retry_after_seconds, bucket: row.blocked_bucket };
    return {
      allowed: true,
      reservation,
      counts: { ipTotal: row.ip_total_count, ipFailure: row.ip_failure_count, accountFailure: row.account_failure_count },
    };
  } catch {
    throw new LimiterUnavailable();
  }
}

export async function finalizeLogin(res: LoginReservation, success: boolean, db: Db = getSurveyPool()): Promise<void> {
  try {
    await db.query('SELECT survey.rate_finalize_login($1, $2, $3, $4, $5)', [res.requestId, res.ipKey, res.accountKey, res.pairKey, success]);
  } catch {
    throw new LimiterUnavailable();
  }
}

export async function resetAccountFailures(secret: string, email: string, db: Db = getSurveyPool()): Promise<number> {
  try {
    const r = await db.query('SELECT survey.rate_reset_account($1) AS n', [hmacKey(secret, 'email', normalizeEmail(email))]);
    return r.rows[0].n;
  } catch {
    throw new LimiterUnavailable();
  }
}

export type ConsumeOutcome = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export async function consume(secret: string, kind: 'read' | 'write', accountId: string, db: Db = getSurveyPool()): Promise<ConsumeOutcome> {
  try {
    const r = await db.query('SELECT * FROM survey.rate_consume($1, $2, $3)', [
      crypto.randomUUID(), kind, hmacKey(secret, 'account', accountId),
    ]);
    const row = r.rows[0];
    return row.allowed ? { allowed: true } : { allowed: false, retryAfterSeconds: row.retry_after_seconds };
  } catch {
    throw new LimiterUnavailable();
  }
}

/** Purge opportuniste (au plus une fois par minute, une seule instance à la fois : décidé par la base). Ne lève jamais. */
export async function purgeRateEvents(db: Db = getSurveyPool()): Promise<number> {
  try {
    const r = await db.query('SELECT survey.rate_purge() AS n');
    return r.rows[0].n;
  } catch {
    return 0;
  }
}
