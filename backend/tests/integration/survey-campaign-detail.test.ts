import crypto from 'crypto';
import pool from '../../src/config/database';
import { closeSurveyPool, getSurveyPool } from '../../src/survey/db';
import { runSurveyMigrations } from '../../src/survey/migrate';
import { createAccount } from '../../src/survey/accounts.service';
import { QUESTIONNAIRE_V1, seedQuestionnaire } from '../../src/survey/questionnaire/seed';
import { progressPercent } from '../../src/survey/campaigns.service';
import { SurveyRole } from '../../src/survey/permissions';
import { api, closeDatabase, resetData, setupDatabase } from './helpers';

/**
 * Détail d'une campagne (phase 3.4) : lecture agrégée côté serveur, modification de l'objectif de collecte
 * (brouillon seulement), trace d'audit, autorisations. Base de test jetable uniquement (voir env.ts : nom en `_test`).
 */
const APP_PASSWORD = 'survey-app-test-pw-9f2c';
const PW = 'Survey-Passw0rd!';
const B = '/api/v1/survey/campaigns';
let surveyUrl = '';
let seededQuestionnaireId = '';
let counter = 0;

beforeAll(async () => {
  await setupDatabase();
  const adminUrl = process.env.TEST_DATABASE_URL as string;
  await pool.query('DROP SCHEMA IF EXISTS survey CASCADE');
  await runSurveyMigrations({ adminUrl, appPassword: APP_PASSWORD });
  const u = new URL(adminUrl);
  u.username = 'survey_app';
  u.password = APP_PASSWORD;
  surveyUrl = u.toString();
  process.env.SURVEY_DATABASE_URL = surveyUrl;
});
const dropFailTrigger = async () => {
  await pool.query('DROP TRIGGER IF EXISTS test_fail_audit ON survey.audit_log');
  await pool.query('DROP FUNCTION IF EXISTS survey.test_fail_audit()');
};
beforeEach(async () => {
  await resetData();
  await dropFailTrigger();
  await pool.query('TRUNCATE survey.accounts, survey.responses, survey.audit_log, survey.questionnaires, survey.campaigns RESTART IDENTITY CASCADE');
  process.env.SURVEY_DATABASE_URL = surveyUrl;
  process.env.SURVEY_JWT_SECRET = 'survey-integration-test-secret-0123456789';
  const s = await seedQuestionnaire(getSurveyPool());
  seededQuestionnaireId = s.questionnaireId;
});
afterAll(async () => {
  await dropFailTrigger().catch(() => undefined);
  await closeSurveyPool();
  await closeDatabase();
});

interface Login { id: string; token: string }
async function mk(role: SurveyRole, supervisor_id?: string): Promise<Login> {
  counter += 1;
  const email = `${role}${counter}@detail.test`;
  const a = await createAccount({ email, full_name: `Compte ${counter}`, role, password: PW, supervisor_id }, null);
  await pool.query('UPDATE survey.accounts SET must_change_password = FALSE WHERE id = $1', [a.id]);
  const res = await api().post('/api/v1/survey/auth/login').send({ email, password: PW });
  return { id: a.id, token: res.body.data.token };
}
const H = (u: { token: string }) => ({ Authorization: `Bearer ${u.token}` });
const create = async (admin: Login, over: Record<string, unknown> = {}) =>
  (await api().post(B).set(H(admin)).send({ name: 'Collecte Dakar et régions', description: 'Besoins sur l’axe Dakar', starts_on: '2026-03-01', ends_on: '2026-03-31', questionnaire_id: seededQuestionnaireId, ...over })).body.data;
const setStatus = (admin: Login, id: string, status: string) => api().post(`${B}/${id}/status`).set(H(admin)).send({ status });
const getDetail = (admin: Login, id: string) => api().get(`${B}/${id}`).set(H(admin));
const patchTarget = (admin: Login, id: string, value: unknown) => api().patch(`${B}/${id}/target`).set(H(admin)).send({ target_interviews: value });

async function insertResponse(campaignId: string, investigatorId: string, status = 'submitted', extra: { version?: number | null; deleted?: boolean } = {}) {
  await pool.query(
    `INSERT INTO survey.responses (client_uuid, campaign_id, questionnaire_version, investigator_id, status, consent_given, consent_text_version, submitted_at, deleted_at)
     VALUES ($1, $2, $3, $4, $5, TRUE, 'consent-v1', NOW(), $6)`,
    [crypto.randomUUID(), campaignId, extra.version === undefined ? 1 : extra.version, investigatorId, status, extra.deleted ? new Date() : null]
  );
}
/** La campagne d'amorçage du questionnaire est « en cours » et une seule campagne peut l'être : on la termine pour pouvoir en activer une. */
const freeActiveSlot = () => pool.query(`UPDATE survey.campaigns SET status = 'closed' WHERE status = 'active'`);
const targetOf = async (id: string) => (await pool.query('SELECT target_interviews FROM survey.campaigns WHERE id = $1', [id])).rows[0].target_interviews as number | null;
const targetAudit = async () => (await pool.query(`SELECT actor_id, actor_role, target_type, target_id, metadata FROM survey.audit_log WHERE action = 'campaign.target_changed' ORDER BY id`)).rows;

describe('progressPercent (règle de calcul)', () => {
  it('arrondit, ne plafonne pas et renvoie null sans objectif', () => {
    expect(progressPercent(0, 800)).toBe(0);
    expect(progressPercent(1, 3)).toBe(33);
    expect(progressPercent(2, 3)).toBe(67);
    expect(progressPercent(1000, 800)).toBe(125);
    expect(progressPercent(5, null)).toBeNull();
    expect(progressPercent(5, 0)).toBeNull();
  });
});

describe('GET /survey/campaigns/:id', () => {
  it('renvoie le détail réel : informations, questionnaire exact, objectif, agrégats', async () => {
    const admin = await mk('survey_admin');
    const c = await create(admin, { target_interviews: 800 });
    const r = await getDetail(admin, c.id);
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d).toMatchObject({
      id: c.id, name: 'Collecte Dakar et régions', description: 'Besoins sur l’axe Dakar', status: 'draft',
      starts_on: '2026-03-01', ends_on: '2026-03-31', target_interviews: 800, target_editable: true, interviews: 0, progress_percent: 0,
    });
    expect(d.questionnaire).toEqual({ id: seededQuestionnaireId, version: 1, title: QUESTIONNAIRE_V1.title, status: 'published' });
  });

  it('ne renvoie aucune donnée individuelle ni identité de répondant', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    const c = await create(admin);
    await insertResponse(c.id, inv.id);
    const d = (await getDetail(admin, c.id)).body.data;
    expect(Object.keys(d).sort()).toEqual(['created_at', 'description', 'ends_on', 'id', 'interviews', 'name', 'progress_percent', 'questionnaire', 'starts_on', 'status', 'target_editable', 'target_interviews']);
    expect(JSON.stringify(d)).not.toMatch(/investigator|respondent|email|answers/i);
  });

  it('campagne introuvable : 404 ; identifiant invalide : 400', async () => {
    const admin = await mk('survey_admin');
    expect((await getDetail(admin, crypto.randomUUID())).status).toBe(404);
    expect((await getDetail(admin, 'pas-un-uuid')).status).toBe(400);
  });

  it('agrège côté serveur : submitted, valid, flagged comptés ; brouillons, rejetés, supprimés et autres campagnes exclus', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    const c = await create(admin, { target_interviews: 10 });
    const other = await create(admin, { name: 'Une autre campagne' });
    for (const s of ['submitted', 'valid', 'flagged']) await insertResponse(c.id, inv.id, s);
    await insertResponse(c.id, inv.id, 'draft');
    await insertResponse(c.id, inv.id, 'rejected');
    await insertResponse(c.id, inv.id, 'submitted', { deleted: true });
    await insertResponse(c.id, inv.id, 'submitted', { version: null });
    await insertResponse(other.id, inv.id, 'submitted');
    const d = (await getDetail(admin, c.id)).body.data;
    expect(d.interviews).toBe(3);
    expect(d.progress_percent).toBe(30);
  });

  it('pas plafonné à 2 000 lignes : 2 105 entretiens sont comptés', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    const c = await create(admin, { target_interviews: 2000 });
    await pool.query(
      `INSERT INTO survey.responses (client_uuid, campaign_id, questionnaire_version, investigator_id, status, consent_given, consent_text_version, submitted_at)
       SELECT gen_random_uuid(), $1, 1, $2, 'submitted', TRUE, 'consent-v1', NOW() FROM generate_series(1, 2105)`,
      [c.id, inv.id]
    );
    const d = (await getDetail(admin, c.id)).body.data;
    expect(d.interviews).toBe(2105);
    expect(d.progress_percent).toBe(105);
  });

  it('collecte vide : zéro ; objectif absent : null et aucun pourcentage', async () => {
    const admin = await mk('survey_admin');
    const c = await create(admin);
    const d = (await getDetail(admin, c.id)).body.data;
    expect(d.interviews).toBe(0);
    expect(d.target_interviews).toBeNull();
    expect(d.progress_percent).toBeNull();
  });

  it('la version affichée est celle associée à la campagne, même si une version plus récente est publiée', async () => {
    const admin = await mk('survey_admin');
    const c = await create(admin);
    await seedQuestionnaire(getSurveyPool(), { ...QUESTIONNAIRE_V1, version: 2 });
    const d = (await getDetail(admin, c.id)).body.data;
    expect(d.questionnaire.id).toBe(seededQuestionnaireId);
    expect(d.questionnaire.version).toBe(1);
  });

  it('exige une authentification et le rôle administrateur', async () => {
    const admin = await mk('survey_admin');
    const c = await create(admin);
    expect((await api().get(`${B}/${c.id}`)).status).toBe(401);
    expect((await getDetail(await mk('supervisor'), c.id)).status).toBe(403);
    expect((await getDetail(await mk('investigator'), c.id)).status).toBe(403);
  });
});

describe('PATCH /survey/campaigns/:id/target', () => {
  it('brouillon : enregistre, renvoie le détail à jour et journalise auteur, campagne, ancienne et nouvelle valeur', async () => {
    const admin = await mk('survey_admin');
    const c = await create(admin, { target_interviews: 800 });
    const r = await patchTarget(admin, c.id, 1200);
    expect(r.status).toBe(200);
    expect(r.body.data.target_interviews).toBe(1200);
    expect(r.body.data.progress_percent).toBe(0);
    expect(await targetOf(c.id)).toBe(1200);
    const a = await targetAudit();
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ actor_id: admin.id, actor_role: 'survey_admin', target_type: 'campaign', target_id: c.id, metadata: { from: 800, to: 1200 } });
  });

  it('définit un objectif sur une campagne qui n’en avait pas (ancienne valeur null), puis le retire (nouvelle valeur null)', async () => {
    const admin = await mk('survey_admin');
    const c = await create(admin);
    expect((await patchTarget(admin, c.id, 500)).status).toBe(200);
    const removed = await patchTarget(admin, c.id, null);
    expect(removed.status).toBe(200);
    expect(removed.body.data.target_interviews).toBeNull();
    expect(removed.body.data.progress_percent).toBeNull();
    expect(await targetOf(c.id)).toBeNull();
    expect((await targetAudit()).map((x) => x.metadata)).toEqual([{ from: null, to: 500 }, { from: 500, to: null }]);
  });

  it.each([[0], [-5], [1.5], ['12'], [true], [[3]], [{}], [2147483648]])('refuse un objectif invalide (%j) sans rien modifier ni journaliser', async (bad) => {
    const admin = await mk('survey_admin');
    const c = await create(admin, { target_interviews: 800 });
    const r = await patchTarget(admin, c.id, bad);
    expect(r.status).toBe(400);
    expect(await targetOf(c.id)).toBe(800);
    expect(await targetAudit()).toHaveLength(0);
  });

  it('refuse une requête sans le champ target_interviews', async () => {
    const admin = await mk('survey_admin');
    const c = await create(admin, { target_interviews: 800 });
    const r = await api().patch(`${B}/${c.id}/target`).set(H(admin)).send({});
    expect(r.status).toBe(400);
    expect(await targetOf(c.id)).toBe(800);
  });

  it('campagne active : refus 409 TARGET_LOCKED, valeur inchangée, aucune trace', async () => {
    const admin = await mk('survey_admin');
    const c = await create(admin, { target_interviews: 800 });
    await freeActiveSlot();
    expect((await setStatus(admin, c.id, 'active')).status).toBe(200);
    const r = await patchTarget(admin, c.id, 900);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('TARGET_LOCKED');
    expect(await targetOf(c.id)).toBe(800);
    expect(await targetAudit()).toHaveLength(0);
    const d = (await getDetail(admin, c.id)).body.data;
    expect(d.target_editable).toBe(false);
    expect(d.target_interviews).toBe(800);
  });

  it('campagne terminée : refus 409 TARGET_LOCKED, y compris pour retirer l’objectif', async () => {
    const admin = await mk('survey_admin');
    const c = await create(admin, { target_interviews: 800 });
    await freeActiveSlot();
    expect((await setStatus(admin, c.id, 'active')).status).toBe(200);
    expect((await setStatus(admin, c.id, 'closed')).status).toBe(200);
    for (const v of [900, null]) {
      const r = await patchTarget(admin, c.id, v);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('TARGET_LOCKED');
    }
    expect(await targetOf(c.id)).toBe(800);
    expect(await targetAudit()).toHaveLength(0);
    expect((await getDetail(admin, c.id)).body.data.target_editable).toBe(false);
  });

  it('campagne introuvable : 404 ; identifiant invalide : 400', async () => {
    const admin = await mk('survey_admin');
    expect((await patchTarget(admin, crypto.randomUUID(), 10)).status).toBe(404);
    expect((await patchTarget(admin, 'x', 10)).status).toBe(400);
  });

  it('exige une authentification et le rôle administrateur ; aucune modification sans droit', async () => {
    const admin = await mk('survey_admin');
    const c = await create(admin, { target_interviews: 800 });
    expect((await api().patch(`${B}/${c.id}/target`).send({ target_interviews: 5 })).status).toBe(401);
    expect((await patchTarget(await mk('supervisor'), c.id, 5)).status).toBe(403);
    expect((await patchTarget(await mk('investigator'), c.id, 5)).status).toBe(403);
    expect(await targetOf(c.id)).toBe(800);
    expect(await targetAudit()).toHaveLength(0);
  });

  it('audit atomique : si l’écriture de l’audit échoue, la modification est annulée (ancienne valeur conservée)', async () => {
    const admin = await mk('survey_admin');
    const c = await create(admin, { target_interviews: 800 });
    // Panne artificielle de l'audit, limitée à cette action (base de test jetable uniquement).
    await pool.query(`CREATE FUNCTION survey.test_fail_audit() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'audit indisponible (test)'; END; $$ LANGUAGE plpgsql`);
    await pool.query(`CREATE TRIGGER test_fail_audit BEFORE INSERT ON survey.audit_log FOR EACH ROW WHEN (NEW.action = 'campaign.target_changed') EXECUTE FUNCTION survey.test_fail_audit()`);
    try {
      const r = await patchTarget(admin, c.id, 1200);
      expect(r.status).toBe(500);
      expect(await targetOf(c.id)).toBe(800);
      expect(await targetAudit()).toHaveLength(0);
    } finally {
      await dropFailTrigger();
    }
    // Une fois l'audit rétabli, la même demande réussit : aucun état partiel n'est resté.
    expect((await patchTarget(admin, c.id, 1200)).status).toBe(200);
    expect(await targetOf(c.id)).toBe(1200);
    expect((await targetAudit()).map((x) => x.metadata)).toEqual([{ from: 800, to: 1200 }]);
  });

  it('succès : la modification et sa trace d’audit sont validées ensemble (une ligne d’audit par modification, pas plus)', async () => {
    const admin = await mk('survey_admin');
    const c = await create(admin, { target_interviews: 10 });
    for (const v of [20, 30, null]) expect((await patchTarget(admin, c.id, v)).status).toBe(200);
    expect((await targetAudit()).map((x) => x.metadata)).toEqual([{ from: 10, to: 20 }, { from: 20, to: 30 }, { from: 30, to: null }]);
    expect(await targetOf(c.id)).toBeNull();
  });

  it('une modification concurrente avec l’activation reste cohérente : objectif, statut et audit vont toujours ensemble', async () => {
    for (let i = 0; i < 5; i += 1) {
      const admin = await mk('survey_admin');
      const c = await create(admin, { name: `Concurrence ${i}`, target_interviews: 800 });
      await freeActiveSlot();
      const [a, b] = await Promise.all([patchTarget(admin, c.id, 900), setStatus(admin, c.id, 'active')]);
      expect(b.status).toBe(200);
      expect((await pool.query('SELECT status FROM survey.campaigns WHERE id = $1', [c.id])).rows[0].status).toBe('active');
      expect([200, 409]).toContain(a.status);
      const audits = (await targetAudit()).filter((x) => x.target_id === c.id);
      if (a.status === 200) {
        // Passée AVANT l'activation : valeur et audit présents ensemble.
        expect(await targetOf(c.id)).toBe(900);
        expect(audits.map((x) => x.metadata)).toEqual([{ from: 800, to: 900 }]);
      } else {
        // Refusée car l'activation a gagné : ni changement ni trace.
        expect(a.body.code).toBe('TARGET_LOCKED');
        expect(await targetOf(c.id)).toBe(800);
        expect(audits).toHaveLength(0);
      }
      // Dans tous les cas, après activation, plus aucune modification.
      expect((await patchTarget(admin, c.id, 1)).status).toBe(409);
    }
  });
});
