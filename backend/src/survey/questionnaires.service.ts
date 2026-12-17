import { getSurveyPool } from './db';
import { SurveyError } from './errors';
import { AuditActor, surveyAuditTx } from './audit';
import { FAMILY_KEY, Issue, normalizeDefinition, templateDefinition, validateDefinition } from './questionnaire/validate';

/**
 * Éditeur de questionnaires (phase 6, administrateur). Cycle : BROUILLON (modifiable) → PUBLIÉ (immuable) → RETIRÉ (n'est plus proposé aux nouvelles campagnes ;
 * les campagnes qui l'utilisent déjà et leurs entretiens ne changent pas). Les transitions sont aussi imposées par un déclencheur en base (migration 015).
 * Publier exige : définition sans aucun problème, version de consentement non réutilisée avec un autre texte, et la confirmation juridique de l'administrateur (enregistrée : qui, quand).
 */
const MAX_BYTES = 200_000;

const slug = (s: string): string => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);

export async function list() {
  const r = await getSurveyPool().query(
    `SELECT q.id, q.family_key, q.version, q.status, q.definition ->> 'title' AS title, q.definition ->> 'language' AS language,
            q.definition -> 'consent' ->> 'version' AS consent_version, q.created_at, q.updated_at, q.consent_validated_at,
            (SELECT count(*)::int FROM survey.campaigns c WHERE c.questionnaire_id = q.id) AS campaigns
       FROM survey.questionnaires q
      ORDER BY lower(coalesce(q.family_key, '')), q.version DESC`);
  return r.rows;
}

export async function get(id: string) {
  const r = await getSurveyPool().query(
    `SELECT q.id, q.family_key, q.version, q.status, q.definition, q.created_at, q.updated_at, q.consent_validated_at,
            (SELECT count(*)::int FROM survey.campaigns c WHERE c.questionnaire_id = q.id) AS campaigns
       FROM survey.questionnaires q WHERE q.id = $1`, [id]);
  if (!r.rowCount) throw new SurveyError(404, 'Questionnaire not found');
  const row = r.rows[0];
  return { ...row, issues: row.status === 'draft' ? await issuesOf(row.id, row.definition) : [] };
}

/** Problèmes de schéma + version de consentement déjà employée avec un autre texte. */
async function issuesOf(id: string, definition: unknown): Promise<Issue[]> {
  const issues = validateDefinition(definition);
  const consent = (definition as { consent?: { version?: unknown } } | null)?.consent;
  if (consent && typeof consent.version === 'string') {
    const clash = await getSurveyPool().query(
      `SELECT 1 FROM survey.questionnaires WHERE id <> $1 AND definition -> 'consent' ->> 'version' = $2 AND definition -> 'consent' IS DISTINCT FROM $3::jsonb LIMIT 1`,
      [id, consent.version, JSON.stringify(consent)]);
    if (clash.rowCount) issues.push({ path: 'consent.version', code: 'consent_version_reused_with_other_text' });
  }
  return issues;
}

export interface CreateInput { title: string; language?: string; copy_from?: string; as?: 'new_version' | 'new_family' }

export async function create(input: CreateInput, actor: AuditActor) {
  const pool = getSurveyPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let family: string;
    let version = 1;
    let def: Record<string, unknown>;
    if (input.copy_from) {
      const src = (await client.query(`SELECT family_key, definition FROM survey.questionnaires WHERE id = $1`, [input.copy_from])).rows[0];
      if (!src) throw new SurveyError(404, 'Source questionnaire not found');
      def = JSON.parse(JSON.stringify(src.definition));
      if (!def.language) def.language = 'fr';
      if (input.as === 'new_version') {
        family = src.family_key;
        if (!family) throw new SurveyError(409, 'The source has no family', 'NO_FAMILY');
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`qfam:${family}`]);
        if ((await client.query(`SELECT 1 FROM survey.questionnaires WHERE family_key = $1 AND status = 'draft'`, [family])).rowCount) {
          throw new SurveyError(409, 'A draft already exists for this survey: finish or publish it first', 'DRAFT_EXISTS');
        }
        version = (await client.query(`SELECT COALESCE(MAX(version), 0)::int + 1 AS v FROM survey.questionnaires WHERE family_key = $1`, [family])).rows[0].v;
      } else {
        family = await freeFamily(client, input.title);
        def.title = input.title;
      }
    } else {
      family = await freeFamily(client, input.title);
      def = templateDefinition(input.title, input.language || 'fr');
      // Identifiant de consentement propre à l'enquête : jamais confondu avec celui d'une autre (un même identifiant = un même texte).
      (def.consent as { version: string }).version = `consent-${family.slice(0, 28)}-1`;
    }
    const stored = normalizeDefinition(def, family, version);
    const r = await client.query(
      `INSERT INTO survey.questionnaires (campaign_id, family_key, version, status, definition, created_by) VALUES (NULL, $1, $2, 'draft', $3, $4) RETURNING id`,
      [family, version, JSON.stringify(stored), actor.id]);
    await surveyAuditTx(client, actor, 'questionnaire.created', { type: 'questionnaire', id: r.rows[0].id }, undefined, { family, version, copied: !!input.copy_from });
    await client.query('COMMIT');
    return get(r.rows[0].id);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    if ((e as { code?: string }).code === '23505') throw new SurveyError(409, 'This questionnaire version already exists', 'VERSION_EXISTS');
    throw e;
  } finally {
    client.release();
  }
}

async function freeFamily(client: { query: (q: string, p?: unknown[]) => Promise<{ rowCount: number | null }> }, title: string): Promise<string> {
  const base = slug(title) || 'enquete';
  for (let i = 0; i < 50; i++) {
    const candidate = (i ? `${base.slice(0, 55)}-${i + 1}` : base).slice(0, 60);
    if (!FAMILY_KEY.test(candidate)) continue;
    if (!(await client.query(`SELECT 1 FROM survey.questionnaires WHERE family_key = $1`, [candidate])).rowCount) return candidate;
  }
  throw new SurveyError(409, 'Could not derive a free name for this survey', 'FAMILY_EXISTS');
}

/** Enregistre un brouillon (même incomplet) et renvoie les problèmes restants. */
export async function save(id: string, definition: unknown, actor: AuditActor) {
  if (JSON.stringify(definition ?? null).length > MAX_BYTES) throw new SurveyError(413, 'The questionnaire is too large', 'TOO_LARGE');
  const client = await getSurveyPool().connect();
  try {
    await client.query('BEGIN');
    const cur = (await client.query(`SELECT status, family_key, version FROM survey.questionnaires WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!cur) throw new SurveyError(404, 'Questionnaire not found');
    if (cur.status !== 'draft') throw new SurveyError(409, 'Only a draft can be edited: create a new version instead', 'NOT_A_DRAFT');
    const stored = normalizeDefinition(definition, cur.family_key, cur.version);
    await client.query(`UPDATE survey.questionnaires SET definition = $2, updated_at = NOW() WHERE id = $1`, [id, JSON.stringify(stored)]);
    await surveyAuditTx(client, actor, 'questionnaire.saved', { type: 'questionnaire', id }, undefined, {});
    await client.query('COMMIT');
    return { id, issues: await issuesOf(id, stored) };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export async function publish(id: string, consentValidated: boolean, actor: AuditActor) {
  if (consentValidated !== true) throw new SurveyError(400, 'The legal validation of the consent text must be confirmed', 'CONSENT_CONFIRMATION_REQUIRED');
  const client = await getSurveyPool().connect();
  try {
    await client.query('BEGIN');
    const cur = (await client.query(`SELECT status, family_key, version, definition FROM survey.questionnaires WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!cur) throw new SurveyError(404, 'Questionnaire not found');
    if (cur.status !== 'draft') throw new SurveyError(409, 'Only a draft can be published', 'NOT_A_DRAFT');
    const issues = await issuesOf(id, cur.definition);
    if (issues.length) throw new SurveyError(409, 'The questionnaire has problems to fix first', 'INVALID_DEFINITION', issues.map((i) => ({ field: i.path, code: i.code })));
    await client.query(`UPDATE survey.questionnaires SET status = 'published', consent_validated_at = NOW(), consent_validated_by = $2, updated_at = NOW() WHERE id = $1`, [id, actor.id]);
    await surveyAuditTx(client, actor, 'questionnaire.published', { type: 'questionnaire', id }, undefined,
      { family: cur.family_key, version: cur.version, consent_version: cur.definition.consent.version, consent_validated: true });
    await client.query('COMMIT');
    return { id, status: 'published' };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export async function retire(id: string, actor: AuditActor) {
  const client = await getSurveyPool().connect();
  try {
    await client.query('BEGIN');
    const cur = (await client.query(`SELECT status, family_key, version FROM survey.questionnaires WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!cur) throw new SurveyError(404, 'Questionnaire not found');
    if (cur.status !== 'published') throw new SurveyError(409, 'Only a published questionnaire can be retired', 'NOT_PUBLISHED');
    await client.query(`UPDATE survey.questionnaires SET status = 'retired', updated_at = NOW() WHERE id = $1`, [id]);
    await surveyAuditTx(client, actor, 'questionnaire.retired', { type: 'questionnaire', id }, undefined, { family: cur.family_key, version: cur.version });
    await client.query('COMMIT');
    return { id, status: 'retired' };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}
