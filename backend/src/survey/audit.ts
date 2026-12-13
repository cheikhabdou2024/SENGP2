import { PoolClient } from 'pg';
import logger from '../utils/logger';
import { getSurveyPool } from './db';

export interface AuditActor {
  id: string | null;
  role: string | null;
}

/**
 * Écrit une ligne du journal d'audit de l'enquête. Ne lève jamais d'erreur : une panne du journal
 * ne doit pas bloquer l'action en cours, elle est seulement signalée dans les logs.
 * `metadata` ne doit contenir aucun secret ni donnée personnelle de répondant.
 */
export async function surveyAudit(
  actor: AuditActor,
  action: string,
  target?: { type: string; id: string },
  ip?: string,
  metadata: Record<string, unknown> = {}
): Promise<void> {
  try {
    await getSurveyPool().query(
      `INSERT INTO survey.audit_log (actor_id, actor_role, action, target_type, target_id, ip, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [actor.id, actor.role, action, target?.type ?? null, target?.id ?? null, ip ?? null, JSON.stringify(metadata)]
    );
  } catch (e) {
    logger.error('Survey audit write failed', { action, message: (e as Error).message });
  }
}

/**
 * Variante TRANSACTIONNELLE : écrit la ligne d'audit avec le client (et donc la transaction) de l'appelant et LÈVE l'erreur
 * en cas d'échec, pour que l'appelant annule toute la transaction. Même table, même format : ce n'est pas un second journal.
 * Réservée aux opérations dont la trace doit être indissociable de la modification (ex. objectif de collecte).
 */
export async function surveyAuditTx(
  client: PoolClient,
  actor: AuditActor,
  action: string,
  target: { type: string; id: string },
  ip?: string,
  metadata: Record<string, unknown> = {}
): Promise<void> {
  await client.query(
    `INSERT INTO survey.audit_log (actor_id, actor_role, action, target_type, target_id, ip, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [actor.id, actor.role, action, target.type, target.id, ip ?? null, JSON.stringify(metadata)]
  );
}
