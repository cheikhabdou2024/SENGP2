import { getSurveyPool } from './db';
import { SurveyError } from './errors';
import { SurveyUser } from './auth';
import { QuestionnaireDefinition, validateSubmission } from './questionnaire/engine';

/**
 * Squelette des réponses d'enquête (phase 1) : création d'un enregistrement avec consentement
 * et lecture limitée au périmètre du compte. Le contenu du questionnaire arrive en phase 2.
 */
const COLUMNS = `id, client_uuid, campaign_id, questionnaire_id, questionnaire_version, investigator_id, status,
  consent_given, consent_text_version, consent_at, language, approx_zone, submitted_at, created_at`;

export interface CreateResponseInput {
  client_uuid: string;
  campaign_id?: string | null;
  questionnaire_version?: number | null;
  consent_given: boolean;
  consent_text_version: string;
  language?: string | null;
  approx_zone?: string | null;
}

/** Idempotent : renvoyer la même `client_uuid` ne crée pas de doublon. */
export async function createResponse(user: SurveyUser, input: CreateResponseInput) {
  if (input.consent_given !== true) throw new SurveyError(400, 'Explicit consent is required');
  const pool = getSurveyPool();
  const inserted = await pool.query(
    `INSERT INTO survey.responses
        (client_uuid, campaign_id, questionnaire_version, investigator_id, consent_given,
         consent_text_version, language, approx_zone)
     VALUES ($1, $2, $3, $4, TRUE, $5, $6, $7)
     ON CONFLICT (client_uuid) DO NOTHING
     RETURNING ${COLUMNS}`,
    [input.client_uuid, input.campaign_id || null, input.questionnaire_version ?? null, user.id,
      input.consent_text_version, input.language || null, input.approx_zone || null]
  );
  if (inserted.rowCount) return { response: inserted.rows[0], created: true };
  // Déjà reçue : on ne la renvoie que si elle appartient bien à cet enquêteur.
  const existing = await pool.query(
    `SELECT ${COLUMNS} FROM survey.responses WHERE client_uuid = $1 AND investigator_id = $2`,
    [input.client_uuid, user.id]
  );
  if (!existing.rowCount) throw new SurveyError(409, 'This client_uuid is already used');
  return { response: existing.rows[0], created: false };
}

export interface ActiveQuestionnaire {
  id: string;
  campaign_id: string;
  campaign_name: string;
  version: number;
  definition: QuestionnaireDefinition;
}

/** Questionnaire publié ASSOCIÉ à la campagne en cours (une seule). Une version publiée plus tard n'en change pas. */
export async function getActiveQuestionnaire(): Promise<ActiveQuestionnaire | null> {
  const r = await getSurveyPool().query(
    `SELECT q.id, c.id AS campaign_id, c.name AS campaign_name, q.version, q.definition
       FROM survey.campaigns c JOIN survey.questionnaires q ON q.id = c.questionnaire_id
      WHERE c.status = 'active' AND q.status = 'published'
      LIMIT 1`
  );
  return r.rows[0] || null;
}

async function loadPublishedQuestionnaire(id: string): Promise<ActiveQuestionnaire> {
  const r = await getSurveyPool().query(
    `SELECT q.id, c.id AS campaign_id, c.name AS campaign_name, q.version, q.definition
       FROM survey.questionnaires q JOIN survey.campaigns c ON c.questionnaire_id = q.id
      WHERE q.id = $1 AND q.status = 'published' AND c.status = 'active'`,
    [id]
  );
  if (!r.rowCount) throw new SurveyError(400, 'Unknown or unavailable questionnaire');
  return r.rows[0];
}

function contactKind(value: string): 'email' | 'phone' | 'other' {
  if (value.includes('@')) return 'email';
  if (/^\+?[\d\s().-]{6,}$/.test(value)) return 'phone';
  return 'other';
}

export interface SubmitInterviewInput {
  client_uuid: string;
  questionnaire_id: string;
  questionnaire_version?: number;
  consent_given: boolean;
  consent_text_version: string;
  language?: string | null;
  started_at?: string | null;
  respondent: Record<string, unknown>;
  answers: Record<string, unknown>;
  contact?: unknown;
}

/**
 * Enregistre un entretien complet en une seule transaction : réponse (avec consentement et
 * version exacte du questionnaire), réponses aux questions, identité et contact du répondant
 * (tables séparées). L'enquêteur est TOUJOURS celui du jeton : aucun champ du corps ne peut le changer.
 * Idempotent sur client_uuid.
 */
export async function submitInterview(user: SurveyUser, input: SubmitInterviewInput) {
  const questionnaire = await loadPublishedQuestionnaire(input.questionnaire_id);
  const def = questionnaire.definition;
  if (input.questionnaire_version !== undefined && input.questionnaire_version !== questionnaire.version) {
    throw new SurveyError(400, 'questionnaire_version does not match the questionnaire');
  }
  if (input.consent_given !== true) throw new SurveyError(400, 'Explicit consent is required');
  if (input.consent_text_version !== def.consent.version) {
    throw new SurveyError(400, 'The consent text version is not the current one');
  }
  const { issues, clean } = validateSubmission(def, { respondent: input.respondent, answers: input.answers, contact: input.contact });
  if (issues.length) throw new SurveyError(400, 'Validation failed', 'VALIDATION_FAILED', issues);

  let startedAt: Date | null = null;
  if (input.started_at) {
    const d = new Date(input.started_at);
    if (!Number.isNaN(d.getTime()) && d.getTime() <= Date.now() + 5 * 60 * 1000) startedAt = d;
  }

  const client = await getSurveyPool().connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query(
      `INSERT INTO survey.responses
          (client_uuid, campaign_id, questionnaire_id, questionnaire_version, investigator_id, status,
           consent_given, consent_text_version, consent_at, language, started_at, submitted_at)
       VALUES ($1, $2, $3, $4, $5, 'submitted', TRUE, $6, NOW(), $7, $8, NOW())
       ON CONFLICT (client_uuid) DO NOTHING
       RETURNING ${COLUMNS}`,
      [input.client_uuid, questionnaire.campaign_id, questionnaire.id, questionnaire.version, user.id,
        def.consent.version, input.language || null, startedAt]
    );
    if (!inserted.rowCount) {
      await client.query('ROLLBACK');
      const existing = await getSurveyPool().query(
        `SELECT ${COLUMNS} FROM survey.responses WHERE client_uuid = $1 AND investigator_id = $2`,
        [input.client_uuid, user.id]
      );
      if (!existing.rowCount) throw new SurveyError(409, 'This client_uuid is already used');
      return { response: existing.rows[0], created: false };
    }
    const response = inserted.rows[0];
    for (const [key, value] of Object.entries(clean.answers)) {
      await client.query(`INSERT INTO survey.answers (response_id, question_key, value) VALUES ($1, $2, $3)`, [
        response.id, key, JSON.stringify(value),
      ]);
    }
    await client.query(
      `INSERT INTO survey.respondent_identity (response_id, first_name, last_name) VALUES ($1, $2, $3)`,
      [response.id, clean.respondent.first_name, clean.respondent.last_name]
    );
    if (clean.contact) {
      await client.query(
        `INSERT INTO survey.respondent_contacts (response_id, contact_kind, contact_value) VALUES ($1, $2, $3)`,
        [response.id, contactKind(clean.contact), clean.contact]
      );
    }
    await client.query('COMMIT');
    return { response, created: true };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/** Fragment SQL du périmètre de lecture, selon le rôle. Le paramètre $1 est toujours l'identifiant du lecteur. */
function scopeClause(user: SurveyUser): string {
  if (user.role === 'survey_admin') return 'TRUE';
  if (user.role === 'supervisor') {
    return 'investigator_id IN (SELECT id FROM survey.accounts WHERE supervisor_id = $1)';
  }
  return 'investigator_id = $1';
}

export async function listResponses(user: SurveyUser, limit: number, offset: number) {
  const r = await getSurveyPool().query(
    `SELECT ${COLUMNS} FROM survey.responses
      WHERE deleted_at IS NULL AND ${scopeClause(user)} AND ($1::uuid IS NOT NULL)
      ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
    [user.id, limit, offset]
  );
  return r.rows;
}

/** Hors périmètre = introuvable (404) : on ne révèle pas l'existence d'un enregistrement d'un autre enquêteur. */
export async function getResponse(user: SurveyUser, id: string) {
  const r = await getSurveyPool().query(
    `SELECT ${COLUMNS} FROM survey.responses
      WHERE id = $2 AND deleted_at IS NULL AND ${scopeClause(user)}`,
    [user.id, id]
  );
  if (!r.rowCount) throw new SurveyError(404, 'Response not found');
  // Réponses aux questions seulement : l'identité et le contact du répondant ne sont pas exposés ici.
  const a = await getSurveyPool().query(`SELECT question_key, value FROM survey.answers WHERE response_id = $1`, [id]);
  const answers: Record<string, unknown> = {};
  for (const row of a.rows) answers[row.question_key] = row.value;
  return { ...r.rows[0], answers };
}
