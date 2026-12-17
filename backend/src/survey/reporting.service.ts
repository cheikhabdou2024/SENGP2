import crypto from 'crypto';
import { PoolClient } from 'pg';
import { getSurveyPool } from './db';
import { SurveyError } from './errors';
import { AuditActor, surveyAuditTx } from './audit';
import { SurveyUser } from './auth';
import { ROLE_REPORTING } from './config';
import { notRejectedSql } from './quality';
import { QuestionnaireDefinition, allQuestions } from './questionnaire/engine';
import { Basis, EXPORT_BASE_COLUMNS, PRIVACY_THRESHOLD, percent, suppressCounts, suppressTable, toCsv } from './reporting';

/**
 * Résultats, tableaux de bord et exports (phase 4).
 *
 * TOUTES les requêtes de ce module s'exécutent sous le rôle SQL `survey_reporting` (SET LOCAL ROLE, transaction en lecture seule) : même une erreur de requête ne peut
 * pas atteindre l'identité ni les contacts des répondants, le journal d'audit ou les comptes (e-mail, téléphone). Les réponses libres (« Autre, précisez »)
 * ne sont jamais lues : seuls les choix (`selected`) le sont.
 *
 * Population : « retenus » = entretiens soumis, non supprimés, avec questionnaire, NON rejetés par un humain ; « valides » = dernière décision humaine « valide » ;
 * « tous » = tous les entretiens soumis, rejetés compris (la colonne review_status les distingue dans l'export).
 */

const COUNTED = `r.campaign_id IS NOT NULL AND r.deleted_at IS NULL AND r.status IN ('submitted', 'valid', 'flagged') AND r.questionnaire_version IS NOT NULL`;
const HUMAN = `(SELECT rv.decision FROM survey.response_reviews rv WHERE rv.response_id = r.id AND rv.reviewer_id IS NOT NULL ORDER BY rv.id DESC LIMIT 1)`;
const FLAGS = `COALESCE((SELECT array_agg(rv.reason_code ORDER BY rv.id) FROM survey.response_reviews rv WHERE rv.response_id = r.id AND rv.reviewer_id IS NULL), '{}')`;

export const EXPORT_MAX_ROWS = 50000;

/** Exécute `fn` sous le rôle de lecture seule, dans un instantané cohérent (REPEATABLE READ, READ ONLY). */
async function asReporting<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await getSurveyPool().connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query(`SET LOCAL ROLE ${ROLE_REPORTING}`);
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

interface Filter { campaignId: string; basis: Basis; zoneId?: string }

/** FROM + WHERE communs : campagne, population (base), périmètre du lecteur (superviseur : son équipe seulement), zone facultative. Alias : r (réponse), ac (enquêteur), ca (affectation). */
function population(user: SurveyUser, f: Filter): { from: string; where: string; params: unknown[] } {
  const params: unknown[] = [f.campaignId];
  const where = [COUNTED, 'r.campaign_id = $1'];
  const from = `survey.responses r JOIN survey.accounts ac ON ac.id = r.investigator_id
              LEFT JOIN survey.campaign_assignments ca ON ca.campaign_id = r.campaign_id AND ca.investigator_id = r.investigator_id`;
  if (user.role === 'supervisor') { params.push(user.id); where.push(`ac.supervisor_id = $${params.length}`); }
  if (f.zoneId) { params.push(f.zoneId); where.push(`ca.zone_id = $${params.length}`); }
  if (f.basis === 'retained') where.push(notRejectedSql('r'));
  if (f.basis === 'valid') where.push(`${HUMAN} = 'valid'`);
  return { from, where: where.join(' AND '), params };
}

async function loadCampaign(c: PoolClient, user: SurveyUser, campaignId: string) {
  const camp = (await c.query(
    `SELECT c.id, c.name, c.status, c.target_interviews, c.questionnaire_id, c.questionnaire_version, q.definition
       FROM survey.campaigns c LEFT JOIN survey.questionnaires q ON q.id = c.questionnaire_id WHERE c.id = $1`, [campaignId])).rows[0];
  if (!camp) throw new SurveyError(404, 'Campaign not found');
  if (user.role === 'supervisor') {
    // Un superviseur ne voit une campagne que si au moins un enquêteur de son équipe y est (ou y a été) affecté : même réponse que « inexistante » sinon.
    const ok = (await c.query(
      `SELECT 1 FROM survey.campaign_assignments a JOIN survey.accounts i ON i.id = a.investigator_id WHERE a.campaign_id = $1 AND i.supervisor_id = $2 LIMIT 1`, [campaignId, user.id])).rowCount;
    if (!ok) throw new SurveyError(404, 'Campaign not found');
  }
  return camp as { id: string; name: string; status: string; target_interviews: number | null; questionnaire_id: string | null; questionnaire_version: number | null; definition: QuestionnaireDefinition | null };
}

const viewerScope = (user: SurveyUser) => (user.role === 'survey_admin' ? 'all' : 'team');

/** Décompte des populations (opérationnel, sans seuil : mêmes nombres que l'avancement). */
async function populationCounts(c: PoolClient, user: SurveyUser, campaignId: string, zoneId?: string) {
  const p = population(user, { campaignId, basis: 'all', zoneId });
  const row = (await c.query(
    `SELECT COUNT(*)::int AS submitted,
            COUNT(*) FILTER (WHERE ${notRejectedSql('r')})::int AS retained,
            COUNT(*) FILTER (WHERE ${HUMAN} = 'valid')::int AS valid,
            COUNT(*) FILTER (WHERE ${HUMAN} = 'rejected')::int AS rejected,
            COUNT(*) FILTER (WHERE ${HUMAN} IS NULL)::int AS to_review
       FROM ${p.from} WHERE ${p.where}`, p.params)).rows[0];
  return row as { submitted: number; retained: number; valid: number; rejected: number; to_review: number };
}

export interface ResultsOptions { basis: Basis; zoneId?: string }

/** Répartitions par question (effectifs sous le seuil masqués), évolution par jour, populations. */
export async function campaignResults(user: SurveyUser, campaignId: string, o: ResultsOptions) {
  return asReporting(async (c) => {
    const camp = await loadCampaign(c, user, campaignId);
    const filter: Filter = { campaignId, basis: o.basis, zoneId: o.zoneId };
    const p = population(user, filter);
    const counts = await populationCounts(c, user, campaignId, o.zoneId);
    const timeline = (await c.query(
      `SELECT to_char((r.submitted_at AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day, COUNT(*)::int AS count
         FROM ${p.from} WHERE ${p.where} AND r.submitted_at IS NOT NULL GROUP BY 1 ORDER BY 1`, p.params)).rows as Array<{ day: string; count: number }>;
    const inBasis = timeline.reduce((s, t) => s + t.count, 0);

    const questions: unknown[] = [];
    let otherVersions = 0;
    if (camp.definition && camp.questionnaire_id) {
      const qp = { ...p, params: [...p.params, camp.questionnaire_id] };
      const qid = `$${qp.params.length}`;
      otherVersions = (await c.query(`SELECT COUNT(*)::int AS n FROM ${p.from} WHERE ${p.where} AND r.questionnaire_id IS DISTINCT FROM ${qid}`, qp.params)).rows[0].n;
      const dist = (await c.query(
        `SELECT a.question_key AS q, o.v AS value, COUNT(*)::int AS n
           FROM ${p.from} JOIN survey.answers a ON a.response_id = r.id
           CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(a.value->'selected') = 'array' THEN a.value->'selected' ELSE '[]'::jsonb END) AS o(v)
          WHERE ${p.where} AND r.questionnaire_id = ${qid} GROUP BY 1, 2`, qp.params)).rows as Array<{ q: string; value: string; n: number }>;
      const answered = (await c.query(
        `SELECT a.question_key AS q, COUNT(*)::int AS n
           FROM ${p.from} JOIN survey.answers a ON a.response_id = r.id
          WHERE ${p.where} AND r.questionnaire_id = ${qid}
            AND jsonb_typeof(a.value->'selected') = 'array' AND jsonb_array_length(a.value->'selected') > 0 GROUP BY 1`, qp.params)).rows as Array<{ q: string; n: number }>;
      const byQ = new Map<string, Map<string, number>>();
      for (const d of dist) { if (!byQ.has(d.q)) byQ.set(d.q, new Map()); byQ.get(d.q)!.set(d.value, d.n); }
      const nBy = new Map(answered.map((a) => [a.q, a.n]));
      const sectionOf = new Map<string, string>();
      for (const s of camp.definition.sections) for (const q of s.questions) sectionOf.set(q.id, s.title);
      for (const q of allQuestions(camp.definition)) {
        const n = nBy.get(q.id) || 0;
        const raw = q.options.map((op) => byQ.get(q.id)?.get(op.value) || 0);
        const masked = n < PRIVACY_THRESHOLD ? { counts: raw.map((v) => (v > 0 ? null : v)), suppressed: n > 0 } : suppressCounts(raw, q.type === 'single');
        const nShown = n > 0 && n < PRIVACY_THRESHOLD ? null : n;
        questions.push({
          id: q.id, number: q.number, section: sectionOf.get(q.id) || null, label: q.label, type: q.type, sensitive: q.sensitive,
          answered: nShown, suppressed: masked.suppressed,
          options: q.options.map((op, i) => ({ value: op.value, label: op.label, count: masked.counts[i], percent: percent(masked.counts[i], nShown) })),
        });
      }
    }
    return {
      campaign: { id: camp.id, name: camp.name, status: camp.status, target_interviews: camp.target_interviews, questionnaire_version: camp.questionnaire_version },
      scope: viewerScope(user), basis: o.basis, threshold: PRIVACY_THRESHOLD, data_as_of: new Date().toISOString(),
      population: counts, in_basis: inBasis, other_versions: otherVersions, timeline, questions,
    };
  });
}

/** Croisement de deux questions : cellules sous le seuil masquées ; total de ligne seulement si aucune cellule de la ligne n'est masquée ; pas de total de colonne. */
export async function campaignCrosstab(user: SurveyUser, campaignId: string, rowId: string, colId: string, o: ResultsOptions) {
  return asReporting(async (c) => {
    const camp = await loadCampaign(c, user, campaignId);
    if (!camp.definition || !camp.questionnaire_id) throw new SurveyError(409, 'No questionnaire is attached to this campaign', 'NO_QUESTIONNAIRE');
    const qs = new Map(allQuestions(camp.definition).map((q) => [q.id, q]));
    const rq = qs.get(rowId);
    const cq = qs.get(colId);
    if (!rq || !cq || rowId === colId) throw new SurveyError(400, 'Choose two different questions of the questionnaire', 'INVALID_QUESTIONS');
    const p = population(user, { campaignId, basis: o.basis, zoneId: o.zoneId });
    const params = [...p.params, camp.questionnaire_id, rowId, colId];
    const n = params.length;
    const sel = (alias: string) => `CASE WHEN jsonb_typeof(${alias}.value->'selected') = 'array' THEN ${alias}.value->'selected' ELSE '[]'::jsonb END`;
    const cells = (await c.query(
      `SELECT x.v AS row_value, y.v AS col_value, COUNT(DISTINCT r.id)::int AS n
         FROM ${p.from}
         JOIN survey.answers a1 ON a1.response_id = r.id AND a1.question_key = $${n - 1}
         JOIN survey.answers a2 ON a2.response_id = r.id AND a2.question_key = $${n}
         CROSS JOIN LATERAL jsonb_array_elements_text(${sel('a1')}) AS x(v)
         CROSS JOIN LATERAL jsonb_array_elements_text(${sel('a2')}) AS y(v)
        WHERE ${p.where} AND r.questionnaire_id = $${n - 2} GROUP BY 1, 2`, params)).rows as Array<{ row_value: string; col_value: string; n: number }>;
    const both = (await c.query(
      `SELECT COUNT(DISTINCT r.id)::int AS n FROM ${p.from}
         JOIN survey.answers a1 ON a1.response_id = r.id AND a1.question_key = $${n - 1} AND jsonb_array_length(${sel('a1')}) > 0
         JOIN survey.answers a2 ON a2.response_id = r.id AND a2.question_key = $${n} AND jsonb_array_length(${sel('a2')}) > 0
        WHERE ${p.where} AND r.questionnaire_id = $${n - 2}`, params)).rows[0].n as number;
    const lookup = new Map(cells.map((x) => [`${x.row_value}\u0000${x.col_value}`, x.n]));
    const small = both < PRIVACY_THRESHOLD;
    const rawTable = rq.options.map((ro) => cq.options.map((co) => lookup.get(`${ro.value}\u0000${co.value}`) || 0));
    // Les cellules d'une ligne se partagent les mêmes personnes si la question en colonne est à choix unique (et inversement pour les colonnes).
    const shown = small ? rawTable.map((r) => r.map((v) => (v > 0 ? null : v))) : suppressTable(rawTable, cq.type === 'single', rq.type === 'single');
    const rows = rq.options.map((ro, i) => {
      const masked = shown[i].some((v) => v === null);
      const total = !masked && !small && rq.type === 'single' && cq.type === 'single' ? rawTable[i].reduce((s, v) => s + v, 0) : null;
      return { value: ro.value, label: ro.label, cells: shown[i], total };
    });
    return {
      campaign: { id: camp.id, name: camp.name }, scope: viewerScope(user), basis: o.basis, threshold: PRIVACY_THRESHOLD,
      row: { id: rq.id, number: rq.number, label: rq.label, type: rq.type }, col: { id: cq.id, number: cq.number, label: cq.label, type: cq.type },
      columns: cq.options.map((co) => ({ value: co.value, label: co.label })), rows, respondents: small ? null : both,
      note: rq.type === 'single' && cq.type === 'single' ? undefined : 'Au moins une des deux questions est à choix multiples : une personne peut figurer dans plusieurs cases.',
    };
  });
}

/** Vue d'ensemble (administrateur : tout ; superviseur : son équipe) : campagnes avec leurs populations, évolution des 30 derniers jours. */
export async function overview(user: SurveyUser) {
  return asReporting(async (c) => {
    const params: unknown[] = [];
    let scope = '';
    if (user.role === 'supervisor') { params.push(user.id); scope = `AND ac.supervisor_id = $1`; }
    const rows = (await c.query(
      `SELECT c.id, c.name, c.status, c.target_interviews,
              COUNT(r.id)::int AS submitted,
              COUNT(r.id) FILTER (WHERE ${notRejectedSql('r')})::int AS retained,
              COUNT(r.id) FILTER (WHERE ${HUMAN} = 'valid')::int AS valid,
              COUNT(r.id) FILTER (WHERE ${HUMAN} = 'rejected')::int AS rejected,
              COUNT(r.id) FILTER (WHERE ${HUMAN} IS NULL)::int AS to_review
         FROM survey.campaigns c
         LEFT JOIN survey.responses r ON r.campaign_id = c.id AND ${COUNTED.replace('r.campaign_id IS NOT NULL AND ', '')} AND EXISTS (SELECT 1 FROM survey.accounts ac WHERE ac.id = r.investigator_id ${scope})
        WHERE c.status IN ('active', 'paused', 'closed')
          ${user.role === 'supervisor' ? `AND EXISTS (SELECT 1 FROM survey.campaign_assignments a JOIN survey.accounts i ON i.id = a.investigator_id WHERE a.campaign_id = c.id AND i.supervisor_id = $1)` : ''}
        GROUP BY c.id ORDER BY c.status = 'active' DESC, c.name`, params)).rows;
    const timeline = (await c.query(
      `SELECT to_char((r.submitted_at AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day, COUNT(*)::int AS count
         FROM survey.responses r JOIN survey.accounts ac ON ac.id = r.investigator_id
        WHERE ${COUNTED} AND ${notRejectedSql('r')} AND r.submitted_at >= (now() AT TIME ZONE 'UTC')::date - 29 ${scope}
        GROUP BY 1 ORDER BY 1`, params)).rows as Array<{ day: string; count: number }>;
    const total = (k: string) => rows.reduce((s, r) => s + (r[k] as number), 0);
    return {
      scope: viewerScope(user), threshold: PRIVACY_THRESHOLD, data_as_of: new Date().toISOString(),
      totals: { submitted: total('submitted'), retained: total('retained'), valid: total('valid'), rejected: total('rejected'), to_review: total('to_review') },
      campaigns: rows, timeline,
    };
  });
}

export type ExportFile = 'data' | 'codebook';
export interface ExportOptions { basis: Basis; file: ExportFile; separator: ';' | ',' }

/**
 * Export CSV d'une campagne (administrateur seulement). Pseudonymisé : identifiant interne de l'entretien, de la campagne et de l'enquêteur ; AUCUN nom, contact,
 * référence d'effacement ni texte libre. Horodaté et AUDITÉ : sans ligne d'audit écrite, rien n'est renvoyé.
 */
export async function exportCampaign(user: SurveyUser, campaignId: string, o: ExportOptions, actor: AuditActor) {
  const built = await asReporting(async (c) => {
    const camp = await loadCampaign(c, user, campaignId);
    const def = camp.definition;
    const questions = def ? allQuestions(def) : [];
    if (o.file === 'codebook') {
      const rows: unknown[][] = [['question_id', 'number', 'section', 'label', 'type', 'sensitive', 'option_value', 'option_label']];
      if (def) for (const s of def.sections) for (const q of s.questions) for (const op of q.options) rows.push([q.id, q.number, s.title, q.label, q.type, q.sensitive ? 'yes' : 'no', op.value, op.label]);
      return { camp, rowCount: rows.length - 1, body: toCsv(rows, o.separator) };
    }
    const p = population(user, { campaignId, basis: o.basis });
    const res = await c.query(
      `SELECT r.id, r.campaign_id, r.investigator_id, z.name AS zone, to_char((r.submitted_at AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS submitted_date,
              CASE WHEN r.started_at IS NULL OR r.submitted_at IS NULL THEN NULL ELSE GREATEST(0, EXTRACT(EPOCH FROM (r.submitted_at - r.started_at)))::int END AS duration_seconds,
              r.language, r.questionnaire_version, COALESCE(${HUMAN}, 'none') AS review_status, array_to_string(${FLAGS}, ';') AS auto_flags,
              (SELECT jsonb_object_agg(a.question_key, CASE WHEN jsonb_typeof(a.value->'selected') = 'array' THEN a.value->'selected' ELSE '[]'::jsonb END)
                 FROM survey.answers a WHERE a.response_id = r.id) AS answers
         FROM ${p.from} LEFT JOIN survey.zones z ON z.id = ca.zone_id
        WHERE ${p.where} ORDER BY r.submitted_at, r.id LIMIT ${EXPORT_MAX_ROWS + 1}`, p.params);
    if (res.rows.length > EXPORT_MAX_ROWS) throw new SurveyError(413, `The export is limited to ${EXPORT_MAX_ROWS} interviews`, 'EXPORT_TOO_LARGE');
    const header = [...EXPORT_BASE_COLUMNS, ...questions.map((q) => q.id)];
    const rows: unknown[][] = [header];
    for (const r of res.rows) {
      const ans = (r.answers || {}) as Record<string, string[]>;
      rows.push([r.id, r.campaign_id, r.investigator_id, r.zone, r.submitted_date, r.duration_seconds, r.language, r.questionnaire_version, r.review_status, r.auto_flags,
        ...questions.map((q) => (ans[q.id] || []).join('|'))]);
    }
    return { camp, rowCount: res.rows.length, body: toCsv(rows, o.separator) };
  });
  const sha256 = crypto.createHash('sha256').update(built.body).digest('hex');
  const exportedAt = new Date().toISOString();
  // Audit D'ABORD, dans sa propre transaction : en cas d'échec, l'export n'est pas livré.
  const client = await getSurveyPool().connect();
  try {
    await client.query('BEGIN');
    await surveyAuditTx(client, actor, 'campaign.exported', { type: 'campaign', id: campaignId }, undefined,
      { file: o.file, basis: o.file === 'data' ? o.basis : null, rows: built.rowCount, sha256, exported_at: exportedAt, campaign_status: built.camp.status });
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
  const slug = built.camp.name.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'campagne';
  const filename = `${slug}-${o.file === 'data' ? `donnees-${o.basis}` : 'dictionnaire'}-${exportedAt.slice(0, 10)}.csv`;
  return { filename, body: '﻿' + built.body, rows: built.rowCount, sha256, exportedAt };
}
