import crypto from 'crypto';
import { getSurveyPool } from './db';
import { SurveyError } from './http';
import { ErasureKeyError, hmacOfReference } from './erasureKeys';
import { requireCollectionKeyring } from './collection';
import { SurveyUser } from './auth';
import { QuestionnaireDefinition, validateSubmission } from './questionnaire/engine';
import { checkTargetReached, notify } from './notifications.service';
import { evaluateInterview, minInterviewSeconds, notRejectedSql, oddHoursCheckEnabled } from './quality';

/** Colonnes publiques d'une réponse : jamais la référence d'effacement (même hachée), jamais l'identité ni le contact du répondant. */
const COLUMNS = `id, client_uuid, campaign_id, questionnaire_id, questionnaire_version, investigator_id, status,
  consent_given, consent_text_version, consent_at, language, approx_zone, submitted_at, created_at`;

export interface ActiveQuestionnaire {
  id: string;
  campaign_id: string;
  campaign_name: string;
  version: number;
  definition: QuestionnaireDefinition;
  /** Version publique de la clé utilisée pour créer localement la référence d'effacement. */
  erasure_key_version: number;
}

/**
 * Questionnaire publié de la campagne EN COURS à laquelle l'enquêteur est AFFECTÉ. Une version publiée plus tard n'en change pas.
 * Administrateur et superviseur (aperçu, sans collecte) : toute campagne en cours, sans affectation requise.
 * Sans campagne affectée : null (404). Plusieurs campagnes affectées : le paramètre campaign_id est obligatoire (409 CAMPAIGN_REQUIRED).
 */
export async function getActiveQuestionnaire(user: SurveyUser, campaignId?: string): Promise<ActiveQuestionnaire | null> {
  const keyring = requireCollectionKeyring(); // 503 COLLECTION_DISABLED sans clé d'effacement, avant tout accès à la base
  const r = await getSurveyPool().query(
    `SELECT q.id, c.id AS campaign_id, c.name AS campaign_name, q.version, q.definition
       FROM survey.campaigns c
       JOIN survey.questionnaires q ON q.id = c.questionnaire_id
      WHERE c.status = 'active' AND q.status = 'published'
        AND ($3::boolean OR EXISTS (SELECT 1 FROM survey.campaign_assignments a WHERE a.campaign_id = c.id AND a.investigator_id = $1 AND a.status = 'active'))
        AND ($2::uuid IS NULL OR c.id = $2)
        AND (c.starts_on IS NULL OR c.starts_on <= (now() AT TIME ZONE 'UTC')::date)
        AND (c.ends_on IS NULL OR c.ends_on >= (now() AT TIME ZONE 'UTC')::date)
      ORDER BY c.starts_on NULLS LAST, c.id
      LIMIT 2`,
    [user.id, campaignId || null, user.role !== 'investigator']
  );
  if (!r.rows[0]) return null;
  if (r.rows.length > 1) throw new SurveyError(409, 'Several campaigns are assigned: choose one', 'CAMPAIGN_REQUIRED');
  return { ...r.rows[0], erasure_key_version: keyring.currentVersion };
}

async function loadPublishedQuestionnaire(user: SurveyUser, id: string, campaignId?: string): Promise<ActiveQuestionnaire> {
  const keyring = requireCollectionKeyring();
  const r = await getSurveyPool().query(
    `SELECT q.id, c.id AS campaign_id, c.name AS campaign_name, q.version, q.definition, c.status AS campaign_status,
            (c.starts_on IS NULL OR c.starts_on <= (now() AT TIME ZONE 'UTC')::date)
              AND (c.ends_on IS NULL OR c.ends_on >= (now() AT TIME ZONE 'UTC')::date) AS in_period,
            EXISTS (SELECT 1 FROM survey.campaign_assignments a WHERE a.campaign_id = c.id AND a.investigator_id = $2 AND a.status = 'active') AS assigned
       FROM survey.questionnaires q JOIN survey.campaigns c ON c.questionnaire_id = q.id
      WHERE q.id = $1 AND q.status = 'published' AND c.status IN ('active', 'paused') AND ($3::uuid IS NULL OR c.id = $3)
      ORDER BY (EXISTS (SELECT 1 FROM survey.campaign_assignments a WHERE a.campaign_id = c.id AND a.investigator_id = $2 AND a.status = 'active')) DESC,
               (c.status = 'active') DESC, c.id
      LIMIT 1`,
    [id, user.id, campaignId || null]
  );
  if (!r.rowCount) throw new SurveyError(400, 'Unknown or unavailable questionnaire');
  const row = r.rows[0];
  if (!row.assigned) throw new SurveyError(403, 'You are not assigned to this campaign', 'NOT_ASSIGNED');
  if (row.campaign_status === 'paused') throw new SurveyError(409, 'This campaign is paused', 'CAMPAIGN_PAUSED');
  if (!row.in_period) throw new SurveyError(409, 'This campaign is outside its collection period', 'CAMPAIGN_OUT_OF_PERIOD');
  const { campaign_status: _s, in_period: _p, assigned: _a, ...q } = row;
  void _s; void _p; void _a;
  return { ...q, erasure_key_version: keyring.currentVersion };
}

function contactKind(value: string): 'email' | 'phone' | 'other' {
  if (value.includes('@')) return 'email';
  if (/^\+?[\d\s().-]{6,}$/.test(value)) return 'phone';
  return 'other';
}

export interface SubmitInterviewInput {
  client_uuid: string;
  erasure_reference: string;
  questionnaire_id: string;
  /** Facultatif : utile si le même questionnaire sert plusieurs campagnes où l'enquêteur est affecté. */
  campaign_id?: string;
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
  const keyring = requireCollectionKeyring(); // 503 COLLECTION_DISABLED : aucune lecture ni écriture sans clé d'effacement
  const questionnaire = await loadPublishedQuestionnaire(user, input.questionnaire_id, input.campaign_id);
  const def = questionnaire.definition;
  if (input.questionnaire_version !== undefined && input.questionnaire_version !== questionnaire.version) {
    throw new SurveyError(400, 'questionnaire_version does not match the questionnaire');
  }
  if (input.consent_given !== true) throw new SurveyError(400, 'Explicit consent is required');
  // Jamais d'entretien « consentement seul » : des réponses sont obligatoires (le moteur contrôle ensuite les questions requises).
  if (!input.answers || typeof input.answers !== 'object' || Array.isArray(input.answers) || Object.keys(input.answers).length === 0) {
    throw new SurveyError(400, 'Validation failed', 'VALIDATION_FAILED', [{ field: 'answers', code: 'required' }]);
  }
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

  // Le navigateur génère et conserve la même référence pendant les reprises réseau ; le serveur ne stocke que son HMAC.
  // La référence doit appartenir à la version courante annoncée par le questionnaire actif.
  let refHmac: Buffer;
  let refVersion: number;
  try {
    const parsed = hmacOfReference(keyring, input.erasure_reference);
    if (parsed.version !== keyring.currentVersion) throw new ErasureKeyError('erasure reference version is not current');
    refHmac = parsed.hmac;
    refVersion = parsed.version;
  } catch (e) {
    if (e instanceof ErasureKeyError) throw new SurveyError(400, 'Invalid erasure reference');
    throw e;
  }

  const canonicalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value && typeof value === 'object') {
      const object = value as Record<string, unknown>;
      return Object.keys(object).sort().reduce<Record<string, unknown>>((out, key) => { out[key] = canonicalize(object[key]); return out; }, {});
    }
    return value;
  };
  const submissionHash = crypto.createHash('sha256').update(JSON.stringify(canonicalize({
    investigator_id: user.id, questionnaire_id: questionnaire.id, questionnaire_version: questionnaire.version,
    consent_given: true, consent_text_version: def.consent.version, language: input.language || null,
    started_at: startedAt?.toISOString() || null, respondent: clean.respondent, answers: clean.answers, contact: clean.contact || null,
  }))).digest();

  const client = await getSurveyPool().connect();
  // La connexion est RENDUE au pool avant toute autre requête du pool (relecture, notifications) : la garder pendant qu'on en demande une seconde
  // fait s'attendre mutuellement les requêtes simultanées dès qu'elles sont aussi nombreuses que les connexions (mesuré : 195 refus 503 sur 200 envois simultanés).
  let released = false;
  const give = () => { if (!released) { released = true; client.release(); } };
  try {
    await client.query('BEGIN');
    const inserted = await client.query(
      `INSERT INTO survey.responses
          (client_uuid, campaign_id, questionnaire_id, questionnaire_version, investigator_id, status,
           consent_given, consent_text_version, consent_at, language, started_at, submitted_at, erasure_ref_hmac, erasure_key_version, submission_hash)
       VALUES ($1, $2, $3, $4, $5, 'submitted', TRUE, $6, NOW(), $7, $8, NOW(), $9, $10, $11)
       ON CONFLICT (client_uuid) DO NOTHING
       RETURNING ${COLUMNS}`,
      [input.client_uuid, questionnaire.campaign_id, questionnaire.id, questionnaire.version, user.id,
        def.consent.version, input.language || null, startedAt, refHmac, refVersion, submissionHash]
    );
    if (!inserted.rowCount) {
      await client.query('ROLLBACK');
      give();
      const existing = await getSurveyPool().query(
        `SELECT ${COLUMNS}, erasure_ref_hmac, erasure_key_version, submission_hash
           FROM survey.responses WHERE client_uuid = $1 AND investigator_id = $2`,
        [input.client_uuid, user.id]
      );
      if (!existing.rowCount) throw new SurveyError(409, 'This client_uuid is already used');
      const saved = existing.rows[0] as typeof existing.rows[number] & { erasure_ref_hmac: Buffer | null; erasure_key_version: number | null; submission_hash: Buffer | null };
      if (!saved.erasure_ref_hmac || !saved.erasure_key_version || !saved.submission_hash ||
          saved.erasure_ref_hmac.length !== refHmac.length || saved.submission_hash.length !== submissionHash.length ||
          !crypto.timingSafeEqual(saved.erasure_ref_hmac, refHmac) || !crypto.timingSafeEqual(saved.submission_hash, submissionHash) ||
          Number(saved.erasure_key_version) !== refVersion) {
        throw new SurveyError(409, 'This client_uuid is already used');
      }
      const publicResponse: Record<string, unknown> = { ...saved };
      for (const internal of ['erasure_ref_hmac', 'erasure_key_version', 'submission_hash']) delete publicResponse[internal];
      return { response: { ...publicResponse, erasure_reference: input.erasure_reference }, created: false };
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
    // Contrôles qualité automatiques (phase 3) : signalements en AJOUT SEUL, dans la même transaction. Ils ne modifient ni ne bloquent l'entretien.
    const reasons: string[] = evaluateInterview(def, clean.answers, { startedAt, submittedAt: new Date(), minSeconds: minInterviewSeconds(), oddHours: oddHoursCheckEnabled() });
    const duplicate = await client.query(
      `SELECT 1 FROM survey.respondent_identity i JOIN survey.responses o ON o.id = i.response_id
        WHERE o.campaign_id = $1 AND o.id <> $2 AND o.deleted_at IS NULL AND o.submitted_at > NOW() - INTERVAL '24 hours'
          AND survey.fold_text(i.first_name) = survey.fold_text($3) AND survey.fold_text(i.last_name) = survey.fold_text($4) LIMIT 1`,
      [questionnaire.campaign_id, response.id, clean.respondent.first_name, clean.respondent.last_name]
    );
    if (duplicate.rowCount) reasons.push('probable_duplicate');
    for (const reason of reasons) {
      await client.query(`INSERT INTO survey.response_reviews (response_id, reviewer_id, decision, reason_code) VALUES ($1, NULL, 'flagged', $2)`, [response.id, reason]);
    }
    // L'audit fait partie de la même transaction que l'entretien : aucune réponse ne peut être validée sans sa trace.
    await client.query(
      `INSERT INTO survey.audit_log (actor_id, actor_role, action, target_type, target_id, metadata)
       VALUES ($1, $2, 'response.submitted', 'response', $3, $4)`,
      [user.id, user.role, response.id, JSON.stringify({ questionnaire_version: response.questionnaire_version })]
    );
    await client.query('COMMIT');
    give();
    // Notifications (au mieux : un échec ici n'annule jamais l'entretien déjà enregistré).
    try {
      const pool = getSurveyPool();
      if (reasons.length && user.supervisor_id) {
        await notify(pool, user.supervisor_id, 'to_review', 'Un entretien signalé est à contrôler', null, 'controle.html', `to_review:${new Date().toISOString().slice(0, 10)}`);
      }
      if (questionnaire.campaign_id) await checkTargetReached(pool, questionnaire.campaign_id);
    } catch { /* sans conséquence */ }
    return { response: { ...response, erasure_reference: input.erasure_reference }, created: true };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    give();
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

/**
 * Liste paginée + TOTAUX EXACTS calculés en base dans le périmètre de visibilité du lecteur : `total` (tous les entretiens visibles) et
 * `today` (soumis aujourd'hui, jour UTC = jour de Dakar, sans heure d'été). La liste peut être tronquée ; les totaux ne le sont jamais.
 */
export async function listResponses(user: SurveyUser, limit: number, offset: number) {
  const pool = getSurveyPool();
  const scope = `deleted_at IS NULL AND ${scopeClause(user)} AND ($1::uuid IS NOT NULL)`;
  const [items, totals] = await Promise.all([
    pool.query(`SELECT ${COLUMNS}, ${notRejectedSql('survey.responses')} IS NOT TRUE AS review_rejected FROM survey.responses WHERE ${scope} ORDER BY created_at DESC LIMIT $2 OFFSET $3`, [user.id, limit, offset]),
    pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE submitted_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')::int AS today
         FROM survey.responses WHERE ${scope} AND ${notRejectedSql('survey.responses')}`,
      [user.id]
    ),
  ]);
  return { items: items.rows, total: totals.rows[0].total as number, today: totals.rows[0].today as number };
}
