import { getSurveyPool } from './db';
import { SurveyError } from './errors';
import { AuditActor, surveyAuditTx } from './audit';

/**
 * Registre des demandes d'effacement (phase 7) : SUIVI administratif d'une demande reçue (délai de réponse de 30 jours).
 * Aucune identité du demandeur n'est enregistrée ici (et la note ne doit pas en contenir) : un numéro de suivi, le canal, les dates, l'issue.
 * L'effacement lui-même n'est JAMAIS exécuté par le service web : il reste la procédure d'exploitation (CLI + registre externe) ; l'administrateur
 * reporte ici l'identifiant d'opération qu'elle a produit.
 */
export const CHANNELS = ['email', 'phone', 'in_person', 'mail', 'other'] as const;
export const STATUSES = ['received', 'searching', 'erased', 'not_found', 'refused'] as const;
export type Channel = (typeof CHANNELS)[number];
export type Status = (typeof STATUSES)[number];

const COLS = `id, received_on::text AS received_on, due_on::text AS due_on, channel, status, operation_id, note, created_at, updated_at, closed_at,
              (status IN ('received', 'searching') AND due_on < CURRENT_DATE) AS overdue,
              upper(substr(replace(id::text, '-', ''), 1, 8)) AS tracking`;

export async function list(status?: string) {
  const r = await getSurveyPool().query(
    `SELECT ${COLS} FROM survey.erasure_requests ${status === 'open' ? `WHERE status IN ('received', 'searching')` : ''} ORDER BY (status IN ('received', 'searching')) DESC, due_on ASC LIMIT 500`);
  return r.rows;
}

export async function create(input: { channel: Channel; received_on?: string; note?: string }, actor: AuditActor) {
  const pool = getSurveyPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `INSERT INTO survey.erasure_requests (channel, received_on, note, created_by, updated_by) VALUES ($1, COALESCE($2::date, CURRENT_DATE), $3, $4, $4) RETURNING ${COLS}`,
      [input.channel, input.received_on ?? null, input.note?.trim() || null, actor.id]);
    await surveyAuditTx(client, actor, 'erasure_request.created', { type: 'erasure_request', id: r.rows[0].id }, undefined, { channel: input.channel });
    await client.query('COMMIT');
    return r.rows[0];
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw mapDbError(e);
  } finally {
    client.release();
  }
}

export async function update(id: string, input: { status?: Status; operation_id?: string | null; note?: string | null }, actor: AuditActor) {
  const pool = getSurveyPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = (await client.query(`SELECT status FROM survey.erasure_requests WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!cur) throw new SurveyError(404, 'Erasure request not found');
    if (['erased', 'not_found', 'refused'].includes(cur.status)) throw new SurveyError(409, 'A processed erasure request cannot be changed', 'REQUEST_CLOSED');
    if (input.status === 'erased' && !input.operation_id) throw new SurveyError(422, 'The erasure operation id is required to mark a request as erased', 'OPERATION_REQUIRED');
    const r = await client.query(
      `UPDATE survey.erasure_requests SET status = COALESCE($2, status), operation_id = COALESCE($3::uuid, operation_id), note = CASE WHEN $4::boolean THEN $5 ELSE note END, updated_by = $6
        WHERE id = $1 RETURNING ${COLS}`,
      [id, input.status ?? null, input.operation_id ?? null, input.note !== undefined, input.note?.trim() || null, actor.id]);
    await surveyAuditTx(client, actor, 'erasure_request.updated', { type: 'erasure_request', id }, undefined, { from: cur.status, to: r.rows[0].status });
    await client.query('COMMIT');
    return r.rows[0];
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw mapDbError(e);
  } finally {
    client.release();
  }
}

function mapDbError(e: unknown): unknown {
  const code = (e as { code?: string }).code;
  if (code === '23000' || code === '23514') return new SurveyError(409, 'This change is not allowed for this request', 'REQUEST_RULE');
  return e;
}
