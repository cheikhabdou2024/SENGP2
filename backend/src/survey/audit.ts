import { PoolClient } from 'pg';
import { log } from './log';
import { getSurveyPool } from './db';

export interface AuditActor {
  id: string | null;
  role: string | null;
}

/**
 * Journal d'audit de Survey. Aucune adresse IP n'est enregistrée (la colonne `ip` reste NULL) ; `metadata` ne doit contenir
 * ni secret, ni donnée personnelle de répondant, ni e-mail. Le paramètre `_ip` est conservé pour la compatibilité des appels : il est ignoré.
 *
 * `surveyAudit` ne lève jamais d'erreur (une panne du journal ne doit pas bloquer l'action en cours : elle est signalée dans les journaux).
 */
export async function surveyAudit(
  actor: AuditActor,
  action: string,
  target?: { type: string; id: string },
  _ip?: string,
  metadata: Record<string, unknown> = {}
): Promise<void> {
  try {
    await getSurveyPool().query(
      `INSERT INTO survey.audit_log (actor_id, actor_role, action, target_type, target_id, metadata)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [actor.id, actor.role, action, target?.type ?? null, target?.id ?? null, JSON.stringify(metadata)]
    );
  } catch {
    log.error({ event: 'audit_write_failed', error_category: 'db_unavailable' });
  }
}

/**
 * Variante TRANSACTIONNELLE : écrit la ligne avec le client (donc la transaction) de l'appelant et LÈVE l'erreur en cas d'échec,
 * pour que l'appelant annule toute la transaction. Même table, même format.
 */
export async function surveyAuditTx(
  client: PoolClient,
  actor: AuditActor,
  action: string,
  target: { type: string; id: string },
  _ip?: string,
  metadata: Record<string, unknown> = {}
): Promise<void> {
  await client.query(
    `INSERT INTO survey.audit_log (actor_id, actor_role, action, target_type, target_id, metadata)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [actor.id, actor.role, action, target.type, target.id, JSON.stringify(metadata)]
  );
}
