import { PoolClient } from 'pg';
import { getSurveyPool } from './db';
import { SurveyError } from './errors';
import { AuditActor, surveyAuditTx } from './audit';
import { collectionState } from './collection';
import { notRejectedSql } from './quality';
import { SurveyUser } from './auth';
import { notify } from './notifications.service';

/**
 * Phase 1 : cycle de vie des campagnes, zones, affectations, objectifs par zone et avancement.
 *
 * Cycle de vie (les transitions sont AUSSI imposées par un déclencheur en base, migration 012) :
 *   brouillon --activer--> en cours <--pause/reprise--> en pause ;  en cours | en pause --clôturer--> terminée (définitif).
 *
 * Activer exige : questionnaire publié associé, période valide (fin non passée), objectif défini, au moins une affectation active,
 * collecte ouverte (clé d'effacement), et la confirmation explicite que le consentement est validé (journalisée).
 */

export type LifecycleAction = 'activate' | 'pause' | 'resume' | 'close';
const EVENT: Record<LifecycleAction, string> = { activate: 'activated', pause: 'paused', resume: 'resumed', close: 'closed' };
const TO: Record<LifecycleAction, string> = { activate: 'active', pause: 'paused', resume: 'active', close: 'closed' };
const FROM: Record<LifecycleAction, readonly string[]> = { activate: ['draft'], pause: ['active'], resume: ['paused'], close: ['active', 'paused'] };

/** Entretien compté : même définition que partout ailleurs (ni brouillon, ni rejeté, ni supprimé). */
const COUNTED = `r.deleted_at IS NULL AND r.status IN ('submitted', 'valid', 'flagged') AND r.questionnaire_version IS NOT NULL AND ${notRejectedSql('r')}`;

export interface TransitionOptions {
  /** Requis pour `activate` : l'administrateur confirme que le texte de consentement de ce questionnaire est validé. */
  consentValidated?: boolean;
}

export async function transitionCampaign(id: string, action: LifecycleAction, actor: AuditActor, opts: TransitionOptions = {}) {
  const client = await getSurveyPool().connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query(
      `SELECT c.status, c.questionnaire_id, c.questionnaire_version, c.starts_on, c.ends_on, c.target_interviews, q.status AS q_status
         FROM survey.campaigns c LEFT JOIN survey.questionnaires q ON q.id = c.questionnaire_id
        WHERE c.id = $1 FOR UPDATE OF c`,
      [id]
    );
    if (!cur.rowCount) throw new SurveyError(404, 'Campaign not found');
    const c = cur.rows[0];
    if (!FROM[action].includes(c.status)) {
      throw new SurveyError(409, `Cannot ${action} a campaign that is ${c.status}`, 'INVALID_TRANSITION');
    }
    if (action === 'activate') {
      const problems: string[] = [];
      if (!c.questionnaire_id || c.q_status !== 'published') problems.push('questionnaire_not_published');
      if (!c.starts_on || !c.ends_on) problems.push('period_missing');
      else if ((await client.query(`SELECT $1::date < (now() AT TIME ZONE 'UTC')::date AS past`, [c.ends_on])).rows[0].past) problems.push('period_ended');
      if (!c.target_interviews) problems.push('target_missing');
      const assigned = (await client.query(
        `SELECT COUNT(*)::int AS n FROM survey.campaign_assignments a JOIN survey.accounts i ON i.id = a.investigator_id
          WHERE a.campaign_id = $1 AND a.status = 'active' AND i.status = 'active'`, [id])).rows[0].n;
      if (!assigned) problems.push('no_active_assignment');
      if (opts.consentValidated !== true) problems.push('consent_confirmation_required');
      if (!collectionState().enabled) problems.push('collection_disabled');
      if (problems.length) throw new SurveyError(409, 'The campaign cannot be activated yet', 'ACTIVATION_BLOCKED', problems.map((p) => ({ field: p, code: 'blocked' })));
    }
    await client.query(`UPDATE survey.campaigns SET status = $2 WHERE id = $1`, [id, TO[action]]);
    await client.query(`INSERT INTO survey.campaign_events (campaign_id, actor_id, event) VALUES ($1, $2, $3)`, [id, actor.id, EVENT[action]]);
    await surveyAuditTx(client, actor, `campaign.${EVENT[action]}`, { type: 'campaign', id }, undefined,
      action === 'activate' ? { consent_validated: true } : {});
    await client.query('COMMIT');
    return { id, status: TO[action] };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

// --- Zones ---------------------------------------------------------------------------------------

export async function listZones() {
  const r = await getSurveyPool().query(`SELECT id, parent_id, name, level FROM survey.zones ORDER BY level, lower(name)`);
  return r.rows;
}

export async function createZone(input: { name: string; parent_id?: string | null }, actor: AuditActor) {
  const client = await getSurveyPool().connect();
  try {
    await client.query('BEGIN');
    let level = 1;
    if (input.parent_id) {
      const p = await client.query(`SELECT level FROM survey.zones WHERE id = $1`, [input.parent_id]);
      if (!p.rowCount) throw new SurveyError(404, 'Parent zone not found');
      level = p.rows[0].level + 1;
      if (level > 4) throw new SurveyError(400, 'Zones cannot be nested deeper than 4 levels', 'ZONE_TOO_DEEP');
    }
    let row;
    try {
      row = (await client.query(`INSERT INTO survey.zones (parent_id, name, level) VALUES ($1, btrim($2), $3) RETURNING id, parent_id, name, level`,
        [input.parent_id || null, input.name, level])).rows[0];
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new SurveyError(409, 'A zone with this name already exists here', 'ZONE_EXISTS');
      throw e;
    }
    await surveyAuditTx(client, actor, 'zone.created', { type: 'zone', id: row.id }, undefined, {});
    await client.query('COMMIT');
    return row;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export async function renameZone(id: string, name: string, actor: AuditActor) {
  const client = await getSurveyPool().connect();
  try {
    await client.query('BEGIN');
    let r;
    try {
      r = await client.query(`UPDATE survey.zones SET name = btrim($2) WHERE id = $1 RETURNING id, parent_id, name, level`, [id, name]);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new SurveyError(409, 'A zone with this name already exists here', 'ZONE_EXISTS');
      throw e;
    }
    if (!r.rowCount) throw new SurveyError(404, 'Zone not found');
    await surveyAuditTx(client, actor, 'zone.renamed', { type: 'zone', id }, undefined, {});
    await client.query('COMMIT');
    return r.rows[0];
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

// --- Affectations --------------------------------------------------------------------------------

async function lockOpenCampaign(client: PoolClient, id: string) {
  const c = await client.query(`SELECT status FROM survey.campaigns WHERE id = $1 FOR UPDATE`, [id]);
  if (!c.rowCount) throw new SurveyError(404, 'Campaign not found');
  if (c.rows[0].status === 'closed') throw new SurveyError(409, 'A closed campaign cannot be changed', 'CAMPAIGN_CLOSED');
  return c.rows[0].status as string;
}

export interface AssignInput { investigator_id: string; zone_id?: string | null; target_interviews?: number | null }

export async function assignInvestigator(campaignId: string, input: AssignInput, actor: AuditActor) {
  const client = await getSurveyPool().connect();
  let released = false;
  try {
    await client.query('BEGIN');
    await lockOpenCampaign(client, campaignId);
    const inv = await client.query(`SELECT status, role FROM survey.accounts WHERE id = $1`, [input.investigator_id]);
    if (!inv.rowCount || inv.rows[0].role !== 'investigator') throw new SurveyError(404, 'Investigator not found');
    if (inv.rows[0].status !== 'active') throw new SurveyError(409, 'Only an active investigator can be assigned', 'INVESTIGATOR_NOT_ACTIVE');
    if (input.zone_id) {
      const z = await client.query(`SELECT 1 FROM survey.zones WHERE id = $1`, [input.zone_id]);
      if (!z.rowCount) throw new SurveyError(404, 'Zone not found');
    }
    // Réaffecter un enquêteur dont l'affectation est terminée la rouvre (même ligne : l'historique de comptage reste cohérent).
    const r = await client.query(
      `INSERT INTO survey.campaign_assignments (campaign_id, investigator_id, zone_id, target_interviews, created_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (campaign_id, investigator_id)
       DO UPDATE SET zone_id = EXCLUDED.zone_id, target_interviews = EXCLUDED.target_interviews, status = 'active', ended_at = NULL
       RETURNING id, campaign_id, investigator_id, zone_id, target_interviews, status`,
      [campaignId, input.investigator_id, input.zone_id || null, input.target_interviews ?? null, actor.id]
    );
    await surveyAuditTx(client, actor, 'campaign.investigator_assigned', { type: 'campaign', id: campaignId }, undefined, { assignment_id: r.rows[0].id });
    await client.query('COMMIT');
    client.release(); // rendue au pool avant les requêtes suivantes (voir responses.service)
    released = true;
    try {
      const camp = (await getSurveyPool().query(`SELECT name FROM survey.campaigns WHERE id = $1`, [campaignId])).rows[0];
      await notify(getSurveyPool(), input.investigator_id, 'assignment', 'Nouvelle campagne affectée', camp ? `Vous êtes affecté(e) à « ${camp.name} ».` : null, 'enqueteur.html', `assignment:${r.rows[0].id}:${Date.now()}`);
    } catch { /* sans conséquence */ }
    return r.rows[0];
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    if (!released) client.release();
  }
}

export async function endAssignment(campaignId: string, assignmentId: string, actor: AuditActor) {
  const client = await getSurveyPool().connect();
  try {
    await client.query('BEGIN');
    await lockOpenCampaign(client, campaignId);
    const r = await client.query(
      `UPDATE survey.campaign_assignments SET status = 'ended', ended_at = NOW()
        WHERE id = $1 AND campaign_id = $2 AND status = 'active' RETURNING id`,
      [assignmentId, campaignId]
    );
    if (!r.rowCount) throw new SurveyError(404, 'Active assignment not found');
    await surveyAuditTx(client, actor, 'campaign.investigator_unassigned', { type: 'campaign', id: campaignId }, undefined, { assignment_id: assignmentId });
    await client.query('COMMIT');
    return { id: assignmentId, status: 'ended' };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export async function setQuotas(campaignId: string, quotas: Array<{ zone_id: string; target_interviews: number }>, actor: AuditActor) {
  const client = await getSurveyPool().connect();
  try {
    await client.query('BEGIN');
    await lockOpenCampaign(client, campaignId);
    const ids = quotas.map((q) => q.zone_id);
    if (new Set(ids).size !== ids.length) throw new SurveyError(400, 'Duplicate zone in quotas', 'DUPLICATE_ZONE');
    if (ids.length) {
      const z = await client.query(`SELECT COUNT(*)::int AS n FROM survey.zones WHERE id = ANY($1::uuid[])`, [ids]);
      if (z.rows[0].n !== ids.length) throw new SurveyError(404, 'Zone not found');
    }
    for (const q of quotas) {
      await client.query(
        `INSERT INTO survey.campaign_quotas (campaign_id, zone_id, target_interviews) VALUES ($1, $2, $3)
         ON CONFLICT (campaign_id, zone_id) DO UPDATE SET target_interviews = EXCLUDED.target_interviews`,
        [campaignId, q.zone_id, q.target_interviews]
      );
    }
    await surveyAuditTx(client, actor, 'campaign.quotas_set', { type: 'campaign', id: campaignId }, undefined, { zones: quotas.length });
    await client.query('COMMIT');
    return { zones: quotas.length };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

// --- Avancement ----------------------------------------------------------------------------------

/** Avancement d'une campagne. Un superviseur ne voit QUE les enquêteurs rattachés à lui ; l'administrateur voit tout. Aucune identité de répondant. */
export async function campaignProgress(campaignId: string, viewer: SurveyUser) {
  const pool = getSurveyPool();
  const c = await pool.query(`SELECT id, name, status, target_interviews FROM survey.campaigns WHERE id = $1`, [campaignId]);
  if (!c.rowCount) throw new SurveyError(404, 'Campaign not found');
  const teamOnly = viewer.role === 'supervisor';
  // Un superviseur ne voit une campagne que si un enquêteur de son équipe y est (ou y a été) affecté : sinon même réponse que « inexistante » (revue de sécurité, 17/12/2026).
  if (teamOnly) {
    const own = await pool.query(`SELECT 1 FROM survey.campaign_assignments a JOIN survey.accounts i ON i.id = a.investigator_id WHERE a.campaign_id = $1 AND i.supervisor_id = $2 LIMIT 1`, [campaignId, viewer.id]);
    if (!own.rowCount) throw new SurveyError(404, 'Campaign not found');
  }
  const params: unknown[] = [campaignId];
  let scope = '';
  if (teamOnly) { params.push(viewer.id); scope = 'AND i.supervisor_id = $2'; }
  const rows = (await pool.query(
    `SELECT a.id AS assignment_id, a.investigator_id, i.full_name, a.status, a.target_interviews, z.id AS zone_id, z.name AS zone_name,
            (SELECT COUNT(*)::int FROM survey.responses r WHERE r.campaign_id = a.campaign_id AND r.investigator_id = a.investigator_id AND ${COUNTED}) AS interviews,
            (SELECT MAX(r.submitted_at) FROM survey.responses r WHERE r.campaign_id = a.campaign_id AND r.investigator_id = a.investigator_id AND ${COUNTED}) AS last_activity
       FROM survey.campaign_assignments a
       JOIN survey.accounts i ON i.id = a.investigator_id
       LEFT JOIN survey.zones z ON z.id = a.zone_id
      WHERE a.campaign_id = $1 ${scope}
      ORDER BY lower(i.full_name)`,
    params
  )).rows;
  const interviews = rows.reduce((s, r) => s + r.interviews, 0);
  const result: Record<string, unknown> = {
    campaign: { id: c.rows[0].id, name: c.rows[0].name, status: c.rows[0].status, target_interviews: c.rows[0].target_interviews },
    scope: teamOnly ? 'team' : 'all',
    interviews,
    investigators: rows,
  };
  if (!teamOnly) {
    // Objectifs et avancement par zone : réservés à la vue globale (un superviseur n'a que sa propre équipe).
    result.zones = (await pool.query(
      `SELECT z.id AS zone_id, z.name AS zone_name, q.target_interviews,
              (SELECT COUNT(*)::int FROM survey.responses r JOIN survey.campaign_assignments a
                  ON a.campaign_id = r.campaign_id AND a.investigator_id = r.investigator_id
                WHERE r.campaign_id = q.campaign_id AND a.zone_id = z.id AND ${COUNTED}) AS interviews
         FROM survey.campaign_quotas q JOIN survey.zones z ON z.id = q.zone_id
        WHERE q.campaign_id = $1 ORDER BY lower(z.name)`, [campaignId])).rows;
  }
  return result;
}

/**
 * Campagnes de l'enquêteur : celles où il est affecté et qui sont en cours ou en pause, avec son propre avancement.
 * Pour un superviseur : les campagnes (en cours, en pause ou terminées) où au moins un enquêteur de son équipe est affecté (sans compteur individuel).
 */
export async function myCampaigns(user: SurveyUser) {
  if (user.role === 'supervisor') {
    return (await getSurveyPool().query(
      `SELECT DISTINCT c.id, c.name, c.status, c.starts_on::text AS starts_on, c.ends_on::text AS ends_on
         FROM survey.campaign_assignments a
         JOIN survey.accounts i ON i.id = a.investigator_id AND i.supervisor_id = $1
         JOIN survey.campaigns c ON c.id = a.campaign_id
        WHERE c.status IN ('active', 'paused', 'closed')
        ORDER BY starts_on NULLS LAST, name`, [user.id])).rows;
  }
  const r = await getSurveyPool().query(
    `SELECT c.id, c.name, c.status, c.starts_on::text AS starts_on, c.ends_on::text AS ends_on,
            COALESCE(a.target_interviews, c.target_interviews) AS target_interviews, z.name AS zone_name,
            (SELECT COUNT(*)::int FROM survey.responses r WHERE r.campaign_id = c.id AND r.investigator_id = a.investigator_id AND ${COUNTED}) AS interviews
       FROM survey.campaign_assignments a
       JOIN survey.campaigns c ON c.id = a.campaign_id
       LEFT JOIN survey.zones z ON z.id = a.zone_id
      WHERE a.investigator_id = $1 AND a.status = 'active' AND c.status IN ('active', 'paused')
      ORDER BY c.starts_on NULLS LAST, lower(c.name)`,
    [user.id]
  );
  return r.rows;
}

export async function listAssignments(campaignId: string) {
  const r = await getSurveyPool().query(
    `SELECT a.id, a.investigator_id, i.full_name, i.status AS investigator_status, a.zone_id, z.name AS zone_name, a.target_interviews, a.status
       FROM survey.campaign_assignments a JOIN survey.accounts i ON i.id = a.investigator_id LEFT JOIN survey.zones z ON z.id = a.zone_id
      WHERE a.campaign_id = $1 ORDER BY a.status, lower(i.full_name)`,
    [campaignId]
  );
  return r.rows;
}
