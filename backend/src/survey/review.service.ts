import { getSurveyPool } from './db';
import { SurveyError } from './errors';
import { AuditActor, surveyAuditTx } from './audit';
import { SurveyUser } from './auth';
import { FLAG_REASONS, notRejectedSql } from './quality';
import { Answer, QuestionnaireDefinition, allQuestions } from './questionnaire/engine';

/**
 * Revue des entretiens (phase 3). Un administrateur voit tout ; un superviseur ne voit et ne contrôle QUE les entretiens des enquêteurs rattachés à lui.
 * Jamais d'identité ni de contact du répondant dans ces réponses : seulement l'enquêteur, la campagne, la durée, les signalements et les réponses aux questions.
 */

const COUNTED = `r.deleted_at IS NULL AND r.status IN ('submitted', 'valid', 'flagged') AND r.questionnaire_version IS NOT NULL`;
const HUMAN = `(SELECT rv.decision FROM survey.response_reviews rv WHERE rv.response_id = r.id AND rv.reviewer_id IS NOT NULL ORDER BY rv.id DESC LIMIT 1)`;
const FLAGS = `COALESCE((SELECT array_agg(rv.reason_code ORDER BY rv.id) FROM survey.response_reviews rv WHERE rv.response_id = r.id AND rv.reviewer_id IS NULL), '{}')`;

/** Fragment SQL du périmètre de lecture ; $1 = identifiant du lecteur. */
function scope(user: SurveyUser): string {
  return user.role === 'survey_admin' ? '($1::uuid IS NOT NULL)' : 'a.supervisor_id = $1';
}

export type QueueState = 'to_review' | 'reviewed' | 'all';

export interface QueueOptions { state: QueueState; campaignId?: string; flaggedOnly?: boolean; limit: number; offset: number }

export async function reviewQueue(user: SurveyUser, o: QueueOptions) {
  const params: unknown[] = [user.id];
  const where = [`r.campaign_id IS NOT NULL`, COUNTED, scope(user)];
  if (o.state === 'to_review') where.push(`${HUMAN} IS NULL`);
  if (o.state === 'reviewed') where.push(`${HUMAN} IS NOT NULL`);
  if (o.campaignId) { params.push(o.campaignId); where.push(`r.campaign_id = $${params.length}`); }
  if (o.flaggedOnly) where.push(`cardinality(${FLAGS}) > 0`);
  const w = where.join(' AND ');
  const from = `FROM survey.responses r JOIN survey.accounts a ON a.id = r.investigator_id JOIN survey.campaigns c ON c.id = r.campaign_id WHERE ${w}`;
  const pool = getSurveyPool();
  const total = (await pool.query(`SELECT COUNT(*)::int AS n ${from}`, params)).rows[0].n as number;
  params.push(o.limit, o.offset);
  const items = (await pool.query(
    `SELECT r.id, r.campaign_id, c.name AS campaign_name, r.investigator_id, a.full_name AS investigator_name, r.submitted_at,
            CASE WHEN r.started_at IS NULL THEN NULL ELSE GREATEST(0, EXTRACT(EPOCH FROM (r.submitted_at - r.started_at)))::int END AS duration_seconds,
            ${FLAGS} AS flags, ${HUMAN} AS decision
       ${from}
      ORDER BY (cardinality(${FLAGS}) > 0) DESC, r.submitted_at ASC, r.id
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  )).rows;
  return { items, total, limit: o.limit, offset: o.offset };
}

/** Détail d'un entretien pour décision : réponses lisibles (libellés), signalements, historique. Sans identité ni contact. */
export async function reviewDetail(user: SurveyUser, id: string) {
  const pool = getSurveyPool();
  const r = (await pool.query(
    `SELECT r.id, r.campaign_id, c.name AS campaign_name, r.investigator_id, a.full_name AS investigator_name, r.submitted_at, r.questionnaire_id,
            CASE WHEN r.started_at IS NULL THEN NULL ELSE GREATEST(0, EXTRACT(EPOCH FROM (r.submitted_at - r.started_at)))::int END AS duration_seconds,
            ${FLAGS} AS flags, ${HUMAN} AS decision
       FROM survey.responses r JOIN survey.accounts a ON a.id = r.investigator_id JOIN survey.campaigns c ON c.id = r.campaign_id
      WHERE r.id = $2 AND ${COUNTED} AND ${scope(user)}`,
    [user.id, id]
  )).rows[0];
  // Hors périmètre ou inexistant : même réponse (aucune fuite d'existence).
  if (!r) throw new SurveyError(404, 'Interview not found');
  const q = (await pool.query(`SELECT definition FROM survey.questionnaires WHERE id = $1`, [r.questionnaire_id])).rows[0];
  const def = q && (q.definition as QuestionnaireDefinition);
  const stored = (await pool.query(`SELECT question_key, value FROM survey.answers WHERE response_id = $1`, [id])).rows as Array<{ question_key: string; value: Answer }>;
  const byKey = new Map(stored.map((x) => [x.question_key, x.value]));
  const answers = def
    ? allQuestions(def).filter((qq) => byKey.has(qq.id)).map((qq) => {
        const a = byKey.get(qq.id) as Answer;
        return { question_id: qq.id, number: qq.number, label: qq.label, selected: (a.selected || []).map((v) => qq.options.find((o) => o.value === v)?.label || v) };
      })
    : [];
  const history = (await pool.query(
    `SELECT rv.decision, rv.reason_code, rv.created_at, p.full_name AS reviewer_name
       FROM survey.response_reviews rv LEFT JOIN survey.accounts p ON p.id = rv.reviewer_id WHERE rv.response_id = $1 ORDER BY rv.id`,
    [id]
  )).rows;
  const { questionnaire_id: _q, ...rest } = r;
  void _q;
  return { ...rest, answers, history };
}

/** Décision humaine. « valid » : motif implicite « checked » ; « flagged » / « rejected » : motif d'une liste fermée. Écrite en ajout seul, auditée dans la même transaction. */
export async function submitReview(user: SurveyUser, id: string, decision: 'valid' | 'flagged' | 'rejected', reason: string | undefined, actor: AuditActor) {
  const code = decision === 'valid' ? 'checked' : reason;
  if (decision !== 'valid' && !(FLAG_REASONS as readonly string[]).includes(code || '')) {
    throw new SurveyError(400, 'A reason from the list is required', 'REASON_REQUIRED');
  }
  const client = await getSurveyPool().connect();
  try {
    await client.query('BEGIN');
    // Deux décisions simultanées sur le même entretien s'enchaînent (verrou consultatif : l'application n'a pas le droit de verrouiller les réponses elles-mêmes) ;
    // la dernière gagne et les deux restent dans l'historique.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [id]);
    const row = (await client.query(
      `SELECT r.id FROM survey.responses r JOIN survey.accounts a ON a.id = r.investigator_id
        WHERE r.id = $2 AND ${COUNTED} AND ${scope(user)}`,
      [user.id, id]
    )).rows[0];
    if (!row) throw new SurveyError(404, 'Interview not found');
    await client.query(`INSERT INTO survey.response_reviews (response_id, reviewer_id, decision, reason_code) VALUES ($1, $2, $3, $4)`, [id, user.id, decision, code]);
    await surveyAuditTx(client, actor, 'response.reviewed', { type: 'response', id }, undefined, { decision, reason_code: code });
    await client.query('COMMIT');
    return { id, decision, reason_code: code };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/** Indicateurs de qualité par enquêteur (périmètre du lecteur), éventuellement pour une campagne. Sans identité de répondant. */
export async function qualitySummary(user: SurveyUser, campaignId?: string) {
  const params: unknown[] = [user.id];
  let camp = '';
  if (campaignId) { params.push(campaignId); camp = `AND r.campaign_id = $2`; }
  const rows = (await getSurveyPool().query(
    `SELECT a.id AS investigator_id, a.full_name,
            COUNT(*)::int AS interviews,
            COUNT(*) FILTER (WHERE ${notRejectedSql('r')})::int AS retained,
            COUNT(*) FILTER (WHERE cardinality(${FLAGS}) > 0)::int AS auto_flagged,
            COUNT(*) FILTER (WHERE ${HUMAN} IS NULL)::int AS to_review,
            COUNT(*) FILTER (WHERE ${HUMAN} = 'valid')::int AS valid,
            COUNT(*) FILTER (WHERE ${HUMAN} = 'flagged')::int AS flagged,
            COUNT(*) FILTER (WHERE ${HUMAN} = 'rejected')::int AS rejected,
            ROUND(AVG(CASE WHEN r.started_at IS NULL THEN NULL ELSE GREATEST(0, EXTRACT(EPOCH FROM (r.submitted_at - r.started_at))) END))::int AS avg_duration_seconds,
            MAX(r.submitted_at) AS last_activity
       FROM survey.responses r JOIN survey.accounts a ON a.id = r.investigator_id
      WHERE ${COUNTED} AND ${scope(user)} ${camp}
      GROUP BY a.id, a.full_name ORDER BY lower(a.full_name)`,
    params
  )).rows;
  return { scope: user.role === 'survey_admin' ? 'all' : 'team', investigators: rows };
}
