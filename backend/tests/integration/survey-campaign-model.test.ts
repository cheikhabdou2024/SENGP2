import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import pool from '../../src/config/database';
import { closeSurveyPool, getSurveyPool } from '../../src/survey/db';
import { runSurveyMigrations } from '../../src/survey/migrate';
import { createAccount } from '../../src/survey/accounts.service';
import { QUESTIONNAIRE_V1, seedQuestionnaire } from '../../src/survey/questionnaire/seed';
import { SurveyRole } from '../../src/survey/permissions';
import { api, closeDatabase, resetData, setupDatabase } from './helpers';

/**
 * Modèle métier des campagnes : A) une seule campagne en cours, B) questionnaire exact et verrouillé,
 * C) effectifs observés, D) recherche sans accents, et reprise des données existantes par la migration 004.
 */
const APP_PASSWORD = 'survey-app-test-pw-9f2c';
const PW = 'Survey-Passw0rd!';
const base = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'survey-conformance.json'), 'utf8')).base;
const MIGRATIONS = path.join(__dirname, '..', '..', 'src', 'survey', 'migrations');
const B = '/api/v1/survey/campaigns';
let adminUrl = '';
let surveyUrl = '';
let seededCampaignId = '';
let seededQuestionnaireId = '';
let counter = 0;

beforeAll(async () => {
  await setupDatabase();
  adminUrl = process.env.TEST_DATABASE_URL as string;
  await pool.query('DROP SCHEMA IF EXISTS survey CASCADE');
  await runSurveyMigrations({ adminUrl, appPassword: APP_PASSWORD });
  const u = new URL(adminUrl);
  u.username = 'survey_app';
  u.password = APP_PASSWORD;
  surveyUrl = u.toString();
  process.env.SURVEY_DATABASE_URL = surveyUrl;
});
beforeEach(async () => {
  await resetData();
  await pool.query('TRUNCATE survey.accounts, survey.responses, survey.audit_log, survey.questionnaires, survey.campaigns RESTART IDENTITY CASCADE');
  process.env.SURVEY_DATABASE_URL = surveyUrl;
  process.env.SURVEY_JWT_SECRET = 'survey-integration-test-secret-0123456789';
  const s = await seedQuestionnaire(getSurveyPool());
  seededCampaignId = s.campaignId;
  seededQuestionnaireId = s.questionnaireId;
});
afterAll(async () => {
  await closeSurveyPool();
  await closeDatabase();
});

interface Login { id: string; token: string }
async function mk(role: SurveyRole, supervisor_id?: string): Promise<Login> {
  counter += 1;
  const email = `${role}${counter}@model.test`;
  const a = await createAccount({ email, full_name: `Compte ${counter}`, role, password: PW, supervisor_id }, null);
  await pool.query('UPDATE survey.accounts SET must_change_password = FALSE WHERE id = $1', [a.id]);
  const res = await api().post('/api/v1/survey/auth/login').send({ email, password: PW });
  return { id: a.id, token: res.body.data.token };
}
const H = (u: { token: string }) => ({ Authorization: `Bearer ${u.token}` });
const list = (admin: Login, qs = '') => api().get(`${B}?limit=50${qs ? `&${qs}` : ''}`).set(H(admin));
const row = async (admin: Login, id: string) => (await list(admin)).body.data.items.find((x: any) => x.id === id);
/** Corps de création valide (dates et version du questionnaire obligatoires). */
const validBody = (name: string, over: Record<string, unknown> = {}) => ({ name, starts_on: '2026-01-10', ends_on: '2026-02-10', questionnaire_id: seededQuestionnaireId, ...over });
/** Campagne en brouillon SANS questionnaire associé (créée avec la version initiale, puis dissociée). */
const draft = async (admin: Login, name: string) => {
  const r = await api().post(B).set(H(admin)).send(validBody(name));
  expect(r.status).toBe(201);
  expect((await api().patch(`${B}/${r.body.data.id}`).set(H(admin)).send({ questionnaire_id: null })).status).toBe(200);
  return (await api().get(`${B}?limit=50`).set(H(admin))).body.data.items.find((x: any) => x.id === r.body.data.id);
};
const publish = async (campaignId: string, version = 1, status = 'published') =>
  (await pool.query(`INSERT INTO survey.questionnaires (campaign_id, version, status, definition) VALUES ($1, $2, $3, '{}') RETURNING id`, [campaignId, version, status])).rows[0].id as string;
const patch = (admin: Login, id: string, body: object) => api().patch(`${B}/${id}`).set(H(admin)).send(body);
const toStatus = (admin: Login, id: string, status: string) => api().post(`${B}/${id}/status`).set(H(admin)).send({ status });
async function ready(admin: Login, name: string) {
  const c = await draft(admin, name);
  const q = await publish(c.id);
  expect((await patch(admin, c.id, { questionnaire_id: q })).status).toBe(200);
  return { id: c.id as string, q };
}
const closeSeeded = () => pool.query(`UPDATE survey.campaigns SET status = 'closed' WHERE id = $1`, [seededCampaignId]);
const countActive = async () => (await pool.query(`SELECT COUNT(*)::int AS n FROM survey.campaigns WHERE status = 'active'`)).rows[0].n as number;
async function insertResponse(campaignId: string, investigatorId: string, status = 'submitted', extra: { qid?: string | null; version?: number } = {}) {
  await pool.query(
    `INSERT INTO survey.responses (client_uuid, campaign_id, questionnaire_id, questionnaire_version, investigator_id, status, consent_given, consent_text_version, submitted_at)
     VALUES ($1, $2, $3, $4, $5, $6, TRUE, 'consent-v1', NOW())`,
    [crypto.randomUUID(), campaignId, extra.qid ?? null, extra.version ?? 1, investigatorId, status]
  );
}
const interview = (questionnaireId: string, version?: number) => ({
  questionnaire_id: questionnaireId, ...(version ? { questionnaire_version: version } : {}), consent_given: true, consent_text_version: 'consent-v1', language: 'fr',
  client_uuid: crypto.randomUUID(), respondent: { first_name: 'Test', last_name: 'Modèle' }, answers: JSON.parse(JSON.stringify(base.answers)),
});

// =================================================================================================
describe('A. une seule campagne en cours', () => {
  it('refuse une seconde activation tant qu’une campagne est en cours (409), l’autorise après sa clôture', async () => {
    const admin = await mk('survey_admin');
    const second = await ready(admin, 'Seconde');
    const r = await toStatus(admin, second.id, 'active');
    expect([r.status, r.body.code]).toEqual([409, 'ACTIVE_CAMPAIGN_EXISTS']);
    expect(await countActive()).toBe(1);
    expect((await row(admin, second.id)).status).toBe('draft');
    await toStatus(admin, seededCampaignId, 'closed');
    expect((await toStatus(admin, second.id, 'active')).status).toBe(200);
    expect(await countActive()).toBe(1);
  });

  it('deux activations simultanées de deux campagnes : une seule réussit, l’autre reçoit 409', async () => {
    const admin = await mk('survey_admin');
    await closeSeeded();
    const a = await ready(admin, 'Concurrente A');
    const b = await ready(admin, 'Concurrente B');
    const [ra, rb] = await Promise.all([toStatus(admin, a.id, 'active'), toStatus(admin, b.id, 'active')]);
    expect([ra.status, rb.status].sort()).toEqual([200, 409]);
    const loser = ra.status === 409 ? ra : rb;
    expect(loser.body.code).toBe('ACTIVE_CAMPAIGN_EXISTS');
    expect(await countActive()).toBe(1);
    expect((await pool.query(`SELECT COUNT(*)::int AS n FROM survey.audit_log WHERE action = 'campaign.status_changed'`)).rows[0].n).toBe(1);
  });

  it('dix activations simultanées de cinq campagnes : exactement une campagne en cours', async () => {
    const admin = await mk('survey_admin');
    await closeSeeded();
    const cs = [];
    for (let i = 0; i < 5; i++) cs.push(await ready(admin, `Course ${i}`));
    const rs = await Promise.all([...cs, ...cs].map((c) => toStatus(admin, c.id, 'active')));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(rs.filter((r) => r.status === 409)).toHaveLength(9);
    expect(await countActive()).toBe(1);
  });

  it('la base elle-même interdit deux campagnes en cours (index unique), même en SQL direct', async () => {
    const admin = await mk('survey_admin');
    await closeSeeded();
    const a = await ready(admin, 'Directe A');
    const b = await ready(admin, 'Directe B');
    await pool.query(`UPDATE survey.campaigns SET status = 'active' WHERE id = $1`, [a.id]);
    await expect(pool.query(`UPDATE survey.campaigns SET status = 'active' WHERE id = $1`, [b.id])).rejects.toMatchObject({ code: '23505', constraint: 'campaigns_single_active' });
    await expect(getSurveyPool().query(`UPDATE survey.campaigns SET status = 'active' WHERE id = $1`, [b.id])).rejects.toMatchObject({ code: '23505' });
    expect(await countActive()).toBe(1);
  });

  it('terminées et brouillons peuvent être nombreux ; la publication d’un questionnaire ne démarre rien', async () => {
    const admin = await mk('survey_admin');
    for (let i = 0; i < 3; i++) await draft(admin, `Brouillon ${i}`);
    await pool.query(`INSERT INTO survey.campaigns (name, status) VALUES ('Close 1', 'closed'), ('Close 2', 'closed')`);
    expect(await countActive()).toBe(1);
    const s = (await list(admin)).body.data.summary;
    expect(s).toEqual({ total: 6, active: 1, draft: 3, closed: 2 });
  });

  it('le script de publication du questionnaire ne crée jamais une seconde campagne en cours', async () => {
    const other = await seedQuestionnaire(getSurveyPool(), { ...QUESTIONNAIRE_V1, campaign_name: 'Autre campagne publiée' });
    expect(other.created).toBe(true);
    const r = await pool.query(`SELECT status, questionnaire_id FROM survey.campaigns WHERE id = $1`, [other.campaignId]);
    expect(r.rows[0]).toEqual({ status: 'draft', questionnaire_id: other.questionnaireId });
    expect(await countActive()).toBe(1);
  });
});

// =================================================================================================
describe('B. questionnaire exact lié à la campagne', () => {
  it('la campagne publiée par le script garde l’identifiant et la version exacts', async () => {
    const admin = await mk('survey_admin');
    const r = await row(admin, seededCampaignId);
    expect([r.status, r.questionnaire_id, r.questionnaire_version]).toEqual(['active', seededQuestionnaireId, 1]);
  });

  it('exige l’association avant l’activation : un questionnaire publié mais non associé ne suffit pas', async () => {
    const admin = await mk('survey_admin');
    await closeSeeded();
    const c = await draft(admin, 'Sans association');
    await publish(c.id);
    const r = await toStatus(admin, c.id, 'active');
    expect([r.status, r.body.code]).toEqual([409, 'NO_QUESTIONNAIRE']);
    expect((await row(admin, c.id)).status).toBe('draft');
  });

  it('n’accepte qu’une version PUBLIÉE (existante) ; une version publiée à l’origine par une autre campagne est sélectionnable', async () => {
    const admin = await mk('survey_admin');
    const c = await draft(admin, 'Cible');
    const other = await draft(admin, 'Autre');
    const foreign = await publish(other.id);
    const unpublished = await publish(c.id, 1, 'draft');
    const retired = await publish(c.id, 2, 'retired');
    for (const bad of [unpublished, retired, crypto.randomUUID()]) {
      const r = await patch(admin, c.id, { questionnaire_id: bad });
      expect([r.status, r.body.code]).toEqual([400, 'INVALID_QUESTIONNAIRE']);
    }
    expect((await patch(admin, c.id, { questionnaire_id: 'pas-un-uuid' })).status).toBe(400);
    expect((await row(admin, c.id)).questionnaire_id).toBeNull();
    // Une version réutilisable : celle d'une autre campagne est acceptée, avec sa version exacte.
    const ok = await patch(admin, c.id, { questionnaire_id: foreign });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ questionnaire_id: foreign, questionnaire_version: 1 });
  });

  it('modifiable en brouillon (changer de version, retirer) ; identifiant et version vont ensemble', async () => {
    const admin = await mk('survey_admin');
    const c = await draft(admin, 'Évolutive');
    const v1 = await publish(c.id, 1);
    const v2 = await publish(c.id, 2);
    expect((await patch(admin, c.id, { questionnaire_id: v1 })).body.data).toMatchObject({ questionnaire_id: v1, questionnaire_version: 1 });
    expect((await patch(admin, c.id, { questionnaire_id: v2 })).body.data).toMatchObject({ questionnaire_id: v2, questionnaire_version: 2 });
    expect((await patch(admin, c.id, { questionnaire_id: null })).body.data).toMatchObject({ questionnaire_id: null, questionnaire_version: null });
    const audit = await pool.query(`SELECT metadata FROM survey.audit_log WHERE action = 'campaign.updated' ORDER BY id`);
    expect(audit.rows.every((a) => a.metadata.fields.includes('questionnaire_id'))).toBe(true);
    await expect(pool.query(`UPDATE survey.campaigns SET questionnaire_version = 7 WHERE id = $1`, [c.id])).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(`UPDATE survey.campaigns SET questionnaire_id = $2, questionnaire_version = 2 WHERE id = $1`, [c.id, v1])).rejects.toMatchObject({ code: '23503' });
  });

  it('verrouillée dès que la campagne est en cours ou terminée (API et base)', async () => {
    const admin = await mk('survey_admin');
    const other = await publish(seededCampaignId, 2);
    // En cours
    const r = await patch(admin, seededCampaignId, { questionnaire_id: other });
    expect([r.status, r.body.code]).toEqual([409, 'QUESTIONNAIRE_LOCKED']);
    expect((await patch(admin, seededCampaignId, { questionnaire_id: null })).body.code).toBe('QUESTIONNAIRE_LOCKED');
    // Même valeur : sans effet, autorisé (le nom reste modifiable)
    expect((await patch(admin, seededCampaignId, { questionnaire_id: seededQuestionnaireId, description: 'Toujours modifiable' })).status).toBe(200);
    // Contournement en SQL direct : la base refuse aussi.
    await expect(pool.query(`UPDATE survey.campaigns SET questionnaire_id = $2, questionnaire_version = 2 WHERE id = $1`, [seededCampaignId, other])).rejects.toMatchObject({ code: '23000' });
    await expect(getSurveyPool().query(`UPDATE survey.campaigns SET questionnaire_id = NULL, questionnaire_version = NULL WHERE id = $1`, [seededCampaignId])).rejects.toBeTruthy();
    // Terminée
    await toStatus(admin, seededCampaignId, 'closed');
    expect((await patch(admin, seededCampaignId, { questionnaire_id: other })).status).toBe(409);
    await expect(pool.query(`UPDATE survey.campaigns SET questionnaire_id = $2, questionnaire_version = 2 WHERE id = $1`, [seededCampaignId, other])).rejects.toMatchObject({ code: '23000' });
    expect((await row(admin, seededCampaignId)).questionnaire_id).toBe(seededQuestionnaireId);
  });

  it('la base refuse une campagne en cours sans questionnaire, à l’insertion comme à la mise à jour', async () => {
    const admin = await mk('survey_admin');
    await closeSeeded();
    const c = await draft(admin, 'Sans questionnaire');
    await expect(pool.query(`UPDATE survey.campaigns SET status = 'active' WHERE id = $1`, [c.id])).rejects.toMatchObject({ code: '23000' });
    await expect(pool.query(`INSERT INTO survey.campaigns (name, status) VALUES ('Directe active', 'active')`)).rejects.toMatchObject({ code: '23000' });
  });

  it('une version publiée PLUS TARD ne modifie ni la campagne en cours, ni le questionnaire servi, ni les entretiens', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    const first = await api().post('/api/v1/survey/responses').set(H(inv)).send(interview(seededQuestionnaireId, 1));
    expect(first.status).toBe(201);
    // Publication de la version 2 de la même campagne.
    const v2 = await seedQuestionnaire(getSurveyPool(), { ...QUESTIONNAIRE_V1, version: 2 });
    expect(v2).toMatchObject({ created: true, campaignId: seededCampaignId, version: 2 });
    expect(v2.questionnaireId).not.toBe(seededQuestionnaireId);
    // La campagne garde la version 1.
    const r = await row(admin, seededCampaignId);
    expect([r.questionnaire_id, r.questionnaire_version, r.status]).toEqual([seededQuestionnaireId, 1, 'active']);
    // Le questionnaire servi à l'enquêteur reste la version 1.
    const served = await api().get('/api/v1/survey/questionnaires/active').set(H(inv));
    expect([served.body.data.id, served.body.data.version]).toEqual([seededQuestionnaireId, 1]);
    // La version 2 est refusée pour un nouvel entretien ; la version 1 est acceptée.
    expect((await api().post('/api/v1/survey/responses').set(H(inv)).send(interview(v2.questionnaireId, 2))).status).toBe(400);
    const again = await api().post('/api/v1/survey/responses').set(H(inv)).send(interview(seededQuestionnaireId, 1));
    expect(again.status).toBe(201);
    // Une demande qui réclame une autre version que celle de la campagne est refusée.
    expect((await api().post('/api/v1/survey/responses').set(H(inv)).send(interview(seededQuestionnaireId, 2))).status).toBe(400);
    // Les entretiens enregistrés gardent campagne, questionnaire et version.
    const rows = (await pool.query(`SELECT campaign_id, questionnaire_id, questionnaire_version FROM survey.responses`)).rows;
    expect(rows).toHaveLength(2);
    for (const x of rows) expect(x).toEqual({ campaign_id: seededCampaignId, questionnaire_id: seededQuestionnaireId, questionnaire_version: 1 });
    // Aucune campagne n'a été modifiée par la publication.
    expect((await pool.query(`SELECT COUNT(*)::int AS n FROM survey.campaigns`)).rows[0].n).toBe(1);
    expect((await pool.query(`SELECT COUNT(*)::int AS n FROM survey.questionnaires WHERE campaign_id = $1`, [seededCampaignId])).rows[0].n).toBe(2);
  });

  it('une nouvelle version n’atteint une campagne que par une NOUVELLE campagne (brouillon, association, démarrage)', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    const v2 = await seedQuestionnaire(getSurveyPool(), { ...QUESTIONNAIRE_V1, version: 2, campaign_name: 'Campagne version 2' });
    // Nouvelle campagne créée en brouillon par le script, associée à SA version 2.
    expect((await row(admin, v2.campaignId)).questionnaire_version).toBe(2);
    expect((await toStatus(admin, v2.campaignId, 'active')).body.code).toBe('ACTIVE_CAMPAIGN_EXISTS');
    await toStatus(admin, seededCampaignId, 'closed');
    expect((await toStatus(admin, v2.campaignId, 'active')).status).toBe(200);
    const served = await api().get('/api/v1/survey/questionnaires/active').set(H(inv));
    expect([served.body.data.id, served.body.data.version]).toEqual([v2.questionnaireId, 2]);
    // L'ancienne campagne terminée garde sa version 1.
    expect((await row(admin, seededCampaignId)).questionnaire_version).toBe(1);
  });

  it('la base protège l’historique : un entretien doit utiliser le questionnaire de sa campagne et ne peut plus en changer', async () => {
    const inv = await mk('investigator');
    const v2 = await seedQuestionnaire(getSurveyPool(), { ...QUESTIONNAIRE_V1, version: 2 });
    await expect(insertResponse(seededCampaignId, inv.id, 'submitted', { qid: v2.questionnaireId, version: 2 })).rejects.toMatchObject({ code: '23000' });
    await expect(insertResponse(seededCampaignId, inv.id, 'submitted', { qid: seededQuestionnaireId, version: 5 })).rejects.toMatchObject({ code: '23000' });
    await insertResponse(seededCampaignId, inv.id, 'submitted', { qid: seededQuestionnaireId, version: 1 });
    const other = (await pool.query(`INSERT INTO survey.campaigns (name) VALUES ('Autre') RETURNING id`)).rows[0].id;
    await expect(pool.query(`UPDATE survey.responses SET campaign_id = $1`, [other])).rejects.toMatchObject({ code: '23000' });
    await expect(pool.query(`UPDATE survey.responses SET questionnaire_id = $1`, [v2.questionnaireId])).rejects.toMatchObject({ code: '23000' });
    await expect(pool.query(`UPDATE survey.responses SET questionnaire_version = 2`)).rejects.toMatchObject({ code: '23000' });
    // Les autres champs restent modifiables (statut de revue, suppression logique).
    await pool.query(`UPDATE survey.responses SET status = 'valid'`);
    // Un entretien sans questionnaire (squelette de la phase 1) reste possible.
    await insertResponse(seededCampaignId, inv.id, 'draft', { qid: null, version: 1 });
  });
});

// =================================================================================================
describe('C. effectifs observés (superviseurs et enquêteurs)', () => {
  it('enquêteurs = comptes enquêteurs distincts ayant soumis ; superviseurs = ceux rattachés à ces enquêteurs, jamais les collecteurs', async () => {
    const admin = await mk('survey_admin');
    const supA = await mk('supervisor');
    const supB = await mk('supervisor');
    const supNoCollector = await mk('supervisor');
    const i1 = await mk('investigator', supA.id);
    const i2 = await mk('investigator', supA.id);
    const i3 = await mk('investigator', supB.id);
    const idleActive = await mk('investigator', supNoCollector.id); // compte actif, rien collecté : ne compte pas
    const alone = await mk('investigator');
    await insertResponse(seededCampaignId, i1.id);
    await insertResponse(seededCampaignId, i1.id, 'valid');
    await insertResponse(seededCampaignId, i2.id, 'flagged');
    await insertResponse(seededCampaignId, i3.id);
    await insertResponse(seededCampaignId, alone.id);
    await insertResponse(seededCampaignId, idleActive.id, 'draft');
    await insertResponse(seededCampaignId, idleActive.id, 'rejected');
    // Un superviseur et un administrateur qui « collectent » (SQL direct) sont des collecteurs, pas des enquêteurs, et ne sont pas superviseurs de la campagne.
    await insertResponse(seededCampaignId, supA.id);
    await insertResponse(seededCampaignId, admin.id);
    const r = await row(admin, seededCampaignId);
    expect(r.investigators).toBe(4); // i1, i2, i3, alone
    expect(r.supervisors).toBe(2); // supA et supB seulement : ni supNoCollector, ni les collecteurs supA/admin en tant que tels
    expect(r.interviews).toBe(7); // tous les entretiens soumis, quel que soit le rôle du collecteur
  });

  it('un compte suspendu qui a collecté reste compté (« ayant soumis »), un compte actif sans entretien jamais', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const gone = await mk('investigator', sup.id);
    await insertResponse(seededCampaignId, gone.id);
    await pool.query(`UPDATE survey.accounts SET status = 'suspended' WHERE id = $1`, [gone.id]);
    await mk('investigator', sup.id);
    const r = await row(admin, seededCampaignId);
    expect([r.investigators, r.supervisors]).toEqual([1, 1]);
  });

  it('campagne sans entretien : 0 enquêteur, 0 superviseur (jamais « indisponible »)', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    await mk('investigator', sup.id);
    const c = await draft(admin, 'Vide');
    expect(await row(admin, c.id)).toMatchObject({ interviews: 0, investigators: 0, supervisors: 0 });
    expect(await row(admin, seededCampaignId)).toMatchObject({ interviews: 0, investigators: 0, supervisors: 0 });
  });

  it('seul le rattachement des enquêteurs de CETTE campagne compte : une autre campagne n’influence pas', async () => {
    const admin = await mk('survey_admin');
    const supA = await mk('supervisor');
    const supB = await mk('supervisor');
    const i1 = await mk('investigator', supA.id);
    const i2 = await mk('investigator', supB.id);
    const other = (await pool.query(`INSERT INTO survey.campaigns (name, status) VALUES ('Ailleurs', 'closed') RETURNING id`)).rows[0].id;
    await insertResponse(seededCampaignId, i1.id);
    await insertResponse(other, i2.id);
    expect(await row(admin, seededCampaignId)).toMatchObject({ investigators: 1, supervisors: 1, interviews: 1 });
    expect(await row(admin, other)).toMatchObject({ investigators: 1, supervisors: 1, interviews: 1 });
  });

  it('un enquêteur sans superviseur n’ajoute aucun superviseur', async () => {
    const admin = await mk('survey_admin');
    const alone = await mk('investigator');
    await insertResponse(seededCampaignId, alone.id);
    expect(await row(admin, seededCampaignId)).toMatchObject({ investigators: 1, supervisors: 0 });
  });

  it('rattachement modifié APRÈS le premier entretien : superviseurs indisponibles (null), enquêteurs inchangés', async () => {
    const admin = await mk('survey_admin');
    const supA = await mk('supervisor');
    const supB = await mk('supervisor');
    const inv = await mk('investigator', supA.id);
    await insertResponse(seededCampaignId, inv.id);
    expect((await row(admin, seededCampaignId)).supervisors).toBe(1);
    await new Promise((r) => setTimeout(r, 30));
    const up = await api().patch(`/api/v1/survey/accounts/${inv.id}`).set(H(admin)).send({ supervisor_id: supB.id });
    expect(up.status).toBe(200);
    const r = await row(admin, seededCampaignId);
    expect(r.supervisors).toBeNull();
    expect([r.investigators, r.interviews]).toEqual([1, 1]);
    // Une autre campagne sans lien avec cet enquêteur n'est pas touchée.
    const clean = (await pool.query(`INSERT INTO survey.campaigns (name, status) VALUES ('Propre', 'closed') RETURNING id`)).rows[0].id;
    expect(await row(admin, clean)).toMatchObject({ supervisors: 0 });
  });

  it('rattachement modifié AVANT le premier entretien : le calcul reste fiable', async () => {
    const admin = await mk('survey_admin');
    const supA = await mk('supervisor');
    const supB = await mk('supervisor');
    const inv = await mk('investigator', supA.id);
    expect((await api().patch(`/api/v1/survey/accounts/${inv.id}`).set(H(admin)).send({ supervisor_id: supB.id })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 30));
    await insertResponse(seededCampaignId, inv.id);
    expect((await row(admin, seededCampaignId)).supervisors).toBe(1);
  });

  it('superviseur rétrogradé ou rôle de l’enquêteur modifié : indisponible plutôt que faux', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const inv = await mk('investigator', sup.id);
    await insertResponse(seededCampaignId, inv.id);
    expect((await row(admin, seededCampaignId)).supervisors).toBe(1);
    await pool.query(`UPDATE survey.accounts SET role = 'investigator' WHERE id = $1`, [sup.id]); // le superviseur n'en est plus un
    expect((await row(admin, seededCampaignId)).supervisors).toBeNull();
  });

  it('la liste ne contient aucune donnée personnelle des enquêteurs ou des superviseurs', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const inv = await mk('investigator', sup.id);
    await insertResponse(seededCampaignId, inv.id);
    const body = JSON.stringify((await list(admin)).body);
    expect(body).not.toMatch(/Compte \d|@model\.test|supervisor_id|investigator_id/);
  });
});

// =================================================================================================
describe('D. recherche insensible à la casse et aux accents', () => {
  const NAMES = ['Éducation des Voyageurs', 'Réseau diaspora', 'Œuvre ÇA', 'L’été à Dakar', `Café Touba`, 'Zone Ñandú', 'Plain ASCII'];
  async function seedNames() {
    await pool.query('TRUNCATE survey.questionnaires, survey.campaigns RESTART IDENTITY CASCADE');
    for (const n of NAMES) await pool.query(`INSERT INTO survey.campaigns (name) VALUES ($1)`, [n]);
  }
  const found = async (admin: Login, q: string) => (await list(admin, `q=${encodeURIComponent(q)}`)).body.data.items.map((x: any) => x.name).sort();

  it('trouve avec ou sans accents, en majuscules ou minuscules', async () => {
    const admin = await mk('survey_admin');
    await seedNames();
    for (const q of ['education', 'EDUCATION', 'éducation', 'ÉDUCATION', 'eDuCaTiOn des']) expect(await found(admin, q)).toEqual(['Éducation des Voyageurs']);
    for (const q of ['reseau', 'RÉSEAU', 'réseau', 'Reseau Diaspora']) expect(await found(admin, q)).toEqual(['Réseau diaspora']);
    expect(await found(admin, 'oeuvre')).toEqual(['Œuvre ÇA']);
    expect(await found(admin, 'œuvre ça')).toEqual(['Œuvre ÇA']);
    expect(await found(admin, 'ca')).toContain('Œuvre ÇA');
    expect(await found(admin, 'nandu')).toEqual(['Zone Ñandú']);
    expect(await found(admin, 'ete a dakar')).toEqual(['L’été à Dakar']);
    expect(await found(admin, "l'ete")).toEqual(['L’été à Dakar']); // apostrophe droite ou typographique
    expect(await found(admin, 'plain ascii')).toEqual(['Plain ASCII']);
  });

  it('gère les accents « décomposés » (e + accent combiné) dans le nom comme dans la recherche', async () => {
    const admin = await mk('survey_admin');
    await seedNames();
    expect(await found(admin, 'cafe')).toEqual([`Café Touba`]);
    expect(await found(admin, 'café')).toEqual([`Café Touba`]);
    expect(await found(admin, `café touba`)).toEqual([`Café Touba`]);
    expect(await found(admin, 'CAFÉ')).toEqual([`Café Touba`]);
  });

  it('reste littérale : « % » « _ » ne sont pas des jokers ; aucun résultat inventé', async () => {
    const admin = await mk('survey_admin');
    await seedNames();
    expect(await found(admin, '%')).toEqual([]);
    expect(await found(admin, '_')).toEqual([]);
    expect(await found(admin, 'zzz')).toEqual([]);
  });

  it('fonctionne sans extension PostgreSQL (unaccent absente) : fonction SQL propre au schéma', async () => {
    const admin = await mk('survey_admin');
    await seedNames();
    const ext = await pool.query(`SELECT COUNT(*)::int AS n FROM pg_extension WHERE extname = 'unaccent'`);
    // La base de test n'a pas l'extension : la recherche fonctionne quand même (et ne la requiert pas).
    expect(ext.rows[0].n).toBe(0);
    expect(await found(admin, 'reseau')).toEqual(['Réseau diaspora']);
    const f = await getSurveyPool().query(`SELECT survey.fold_text('ÀÉÎÕÜ Ÿ ç œ Æ ’') AS t, survey.fold_text(NULL) AS n`);
    expect(f.rows[0]).toEqual({ t: 'aeiou y c oe ae \'', n: '' });
  });

  it('l’unicité des noms est aussi insensible aux accents et à la casse', async () => {
    const admin = await mk('survey_admin');
    await draft(admin, 'Réseau diaspora');
    for (const n of ['reseau DIASPORA', 'RÉSEAU DIASPORA', 'Reseau diaspora']) {
      expect((await api().post(B).set(H(admin)).send(validBody(n))).status).toBe(409);
    }
    const c = await draft(admin, 'Autre nom');
    expect((await patch(admin, c.id, { name: 'RESEAU diaspora' })).status).toBe(409);
  });

  it('deux créations SIMULTANÉES du même nom (ou d’un nom équivalent) : une seule est créée, l’autre reçoit 409', async () => {
    const admin = await mk('survey_admin');
    const names = ['Course Éducation', 'course education', 'COURSE ÉDUCATION', 'Course Education', 'course éducation'];
    const rs = await Promise.all(names.map((name) => api().post(B).set(H(admin)).send(validBody(name))));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    expect(rs.filter((r) => r.status === 409)).toHaveLength(4);
    const n = (await pool.query(`SELECT COUNT(*)::int AS n FROM survey.campaigns WHERE survey.fold_text(name) = 'course education'`)).rows[0].n;
    expect(n).toBe(1);
  });

  it('deux renommages simultanés vers le même nom : un seul aboutit', async () => {
    const admin = await mk('survey_admin');
    const a = await draft(admin, 'Source A');
    const b = await draft(admin, 'Source B');
    const rs = await Promise.all([patch(admin, a.id, { name: 'Cible commune' }), patch(admin, b.id, { name: 'cible COMMUNE' })]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('la base elle-même refuse deux noms équivalents (index unique sur survey.fold_text(name)), même en SQL direct', async () => {
    await pool.query(`INSERT INTO survey.campaigns (name) VALUES ('Café Touba')`);
    await expect(pool.query(`INSERT INTO survey.campaigns (name) VALUES ('CAFE TOUBA')`)).rejects.toMatchObject({ code: '23505', constraint: 'campaigns_name_folded_key' });
    await expect(getSurveyPool().query(`INSERT INTO survey.campaigns (name) VALUES ('café touba')`)).rejects.toMatchObject({ code: '23505' });
  });

  it('combine recherche, statut et période', async () => {
    const admin = await mk('survey_admin');
    await seedNames();
    await pool.query(`UPDATE survey.campaigns SET starts_on = '2025-03-01', ends_on = '2025-03-31' WHERE name = 'Réseau diaspora'`);
    const r = await list(admin, `q=reseau&status=draft&from=2025-03-15&to=2025-03-16`);
    expect(r.body.data.items.map((x: any) => x.name)).toEqual(['Réseau diaspora']);
    expect((await list(admin, `q=reseau&status=closed`)).body.data.items).toEqual([]);
  });
});

// =================================================================================================
describe('migration 004 : reprise des données existantes', () => {
  async function legacySchema() {
    // Reconstitue une base « avant 004 » : migrations 001 à 003 seulement.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'survey-legacy-'));
    for (const f of fs.readdirSync(MIGRATIONS).filter((x) => /^00[123]_/.test(x))) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(tmp, f));
    await pool.query('DROP SCHEMA IF EXISTS survey CASCADE');
    await runSurveyMigrations({ adminUrl, appPassword: APP_PASSWORD, dir: tmp });
    return tmp;
  }
  const restore = async () => {
    await pool.query('DROP SCHEMA IF EXISTS survey CASCADE');
    await runSurveyMigrations({ adminUrl, appPassword: APP_PASSWORD });
  };

  it('relie les campagnes lancées ou terminées à la version qui leur était servie, sans toucher aux réponses', async () => {
    const tmp = await legacySchema();
    try {
      const mkc = async (name: string, status: string) => (await pool.query(`INSERT INTO survey.campaigns (name, status) VALUES ($1, $2) RETURNING id`, [name, status])).rows[0].id as string;
      const mkq = async (cid: string, version: number, status: string) =>
        (await pool.query(`INSERT INTO survey.questionnaires (campaign_id, version, status, definition) VALUES ($1, $2, $3, '{}') RETURNING id`, [cid, version, status])).rows[0].id as string;
      const active = await mkc('Héritée en cours', 'active');
      const a1 = await mkq(active, 1, 'published');
      const a2 = await mkq(active, 2, 'published'); // la plus récente : celle qui était servie
      await mkq(active, 3, 'draft'); // brouillon : jamais servie
      const closed = await mkc('Héritée terminée', 'closed');
      const c1 = await mkq(closed, 1, 'published');
      const draftC = await mkc('Héritée brouillon', 'draft');
      await mkq(draftC, 1, 'published');
      const noQ = await mkc('Héritée sans questionnaire', 'closed');
      const acc = (await pool.query(`INSERT INTO survey.accounts (email, full_name, password_hash, role) VALUES ('legacy@x.test', 'Legacy', 'x', 'investigator') RETURNING id`)).rows[0].id;
      for (const [qid, v] of [[a1, 1], [a2, 2], [c1, 1]] as const) {
        const cid = qid === c1 ? closed : active;
        await pool.query(
          `INSERT INTO survey.responses (client_uuid, campaign_id, questionnaire_id, questionnaire_version, investigator_id, status, consent_given, consent_text_version, submitted_at)
           VALUES ($1, $2, $3, $4, $5, 'submitted', TRUE, 'consent-v1', NOW())`,
          [crypto.randomUUID(), cid, qid, v, acc]
        );
      }
      const before = JSON.stringify((await pool.query(`SELECT id, campaign_id, questionnaire_id, questionnaire_version, status FROM survey.responses ORDER BY id`)).rows);

      const res = await runSurveyMigrations({ adminUrl, appPassword: APP_PASSWORD });
      expect(res.applied).toEqual(['004_campaign_model.sql', '005_campaign_creation.sql', '006_idempotency_keys.sql']);

      const links = Object.fromEntries((await pool.query(`SELECT id, questionnaire_id AS q, questionnaire_version AS v FROM survey.campaigns`)).rows.map((r) => [r.id, r]));
      expect([links[active].q, links[active].v]).toEqual([a2, 2]);
      expect([links[closed].q, links[closed].v]).toEqual([c1, 1]);
      expect([links[draftC].q, links[draftC].v]).toEqual([null, null]); // un brouillon n'est lié qu'explicitement
      expect([links[noQ].q, links[noQ].v]).toEqual([null, null]);
      // Réponses historiques intactes (y compris celle de la version 1 d'une campagne désormais liée à la version 2).
      expect(JSON.stringify((await pool.query(`SELECT id, campaign_id, questionnaire_id, questionnaire_version, status FROM survey.responses ORDER BY id`)).rows)).toBe(before);
      // Les protections sont actives sur ces données reprises.
      await expect(pool.query(`UPDATE survey.campaigns SET questionnaire_id = $2, questionnaire_version = 1 WHERE id = $1`, [active, a1])).rejects.toMatchObject({ code: '23000' });
      await expect(pool.query(`UPDATE survey.campaigns SET status = 'active' WHERE id = $1`, [closed])).rejects.toMatchObject({ code: '23505' });
      // Une seconde exécution est sans effet.
      expect((await runSurveyMigrations({ adminUrl, appPassword: APP_PASSWORD })).applied).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      await restore();
    }
  });

  it('refuse clairement de s’appliquer si plusieurs campagnes sont déjà « en cours », sans rien modifier', async () => {
    const tmp = await legacySchema();
    try {
      await pool.query(`INSERT INTO survey.campaigns (name, status) VALUES ('Active 1', 'active'), ('Active 2', 'active')`);
      await expect(runSurveyMigrations({ adminUrl, appPassword: APP_PASSWORD })).rejects.toThrow(/Plusieurs campagnes sont/);
      const cols = (await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'survey' AND table_name = 'campaigns'`)).rows.map((r) => r.column_name);
      expect(cols).not.toContain('questionnaire_id'); // transaction annulée
      const done = (await pool.query(`SELECT name FROM survey.schema_migrations`)).rows.map((r) => r.name);
      expect(done).not.toContain('004_campaign_model.sql');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      await restore();
    }
  });

  it('s’arrête clairement si deux campagnes existantes ont des noms équivalents (casse, accents, apostrophes), sans état partiel', async () => {
    const tmp = await legacySchema();
    try {
      // Historiquement, rien n'empêchait ces doublons en base.
      await pool.query(`INSERT INTO survey.campaigns (name, status) VALUES
        ('Réseau diaspora', 'draft'), ('RESEAU DIASPORA', 'draft'),
        ('L’été à Dakar', 'closed'), ('l''ete a dakar', 'closed'), ('Nom unique', 'draft'),
        ('Doublon exact', 'draft'), ('Doublon exact', 'draft')`);
      const err = await runSurveyMigrations({ adminUrl, appPassword: APP_PASSWORD }).then(() => null, (e: Error) => e);
      expect(err).not.toBeNull();
      expect(err!.message).toMatch(/004_campaign_model\.sql failed/);
      expect(err!.message).toMatch(/noms identiques une fois la casse et les accents ignorés/);
      // Le message désigne chaque groupe de doublons, et seulement eux.
      // (l'ordre des deux noms d'un même groupe n'a pas d'importance)
      const group = (a: string, b: string) => new RegExp(`\\[(« ${a} », « ${b} »|« ${b} », « ${a} »)\\]`);
      expect(err!.message).toMatch(group('Réseau diaspora', 'RESEAU DIASPORA'));
      expect(err!.message).toMatch(group('L’été à Dakar', "l'ete a dakar"));
      expect(err!.message).toMatch(group('Doublon exact', 'Doublon exact'));
      expect(err!.message).not.toContain('Nom unique');
      // Transaction annulée : aucune trace de la migration.
      expect((await pool.query(`SELECT name FROM survey.schema_migrations`)).rows.map((r) => r.name)).not.toContain('004_campaign_model.sql');
      const cols = (await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'survey' AND table_name = 'campaigns'`)).rows.map((r) => r.column_name);
      expect(cols).not.toContain('questionnaire_id');
      expect((await pool.query(`SELECT COUNT(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'survey' AND p.proname IN ('fold_text', 'campaign_rules', 'response_matches_campaign')`)).rows[0].n).toBe(0);
      expect((await pool.query(`SELECT COUNT(*)::int AS n FROM pg_indexes WHERE schemaname = 'survey' AND indexname IN ('campaigns_name_folded_key', 'campaigns_single_active')`)).rows[0].n).toBe(0);
      expect((await pool.query(`SELECT COUNT(*)::int AS n FROM survey.campaigns`)).rows[0].n).toBe(7); // aucune donnée modifiée ni supprimée
      // Après correction (renommage), la migration s'applique normalement.
      await pool.query(`UPDATE survey.campaigns SET name = 'Réseau diaspora bis' WHERE name = 'RESEAU DIASPORA'`);
      await pool.query(`UPDATE survey.campaigns SET name = 'Été Dakar bis' WHERE name = 'l''ete a dakar'`);
      await pool.query(`UPDATE survey.campaigns SET name = 'Doublon exact 2' WHERE id = (SELECT id FROM survey.campaigns WHERE name = 'Doublon exact' ORDER BY id LIMIT 1)`);
      expect((await runSurveyMigrations({ adminUrl, appPassword: APP_PASSWORD })).applied).toEqual(['004_campaign_model.sql', '005_campaign_creation.sql', '006_idempotency_keys.sql']);
      await expect(pool.query(`INSERT INTO survey.campaigns (name) VALUES ('reseau DIASPORA')`)).rejects.toMatchObject({ code: '23505' });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      await restore();
    }
  });

  it('applique la migration normalement quand les noms existants sont tous distincts après pliage', async () => {
    const tmp = await legacySchema();
    try {
      await pool.query(`INSERT INTO survey.campaigns (name, status) VALUES ('Café', 'draft'), ('Cafés', 'draft'), ('Cafe Touba', 'closed'), ('Café Tuba', 'draft')`);
      expect((await runSurveyMigrations({ adminUrl, appPassword: APP_PASSWORD })).applied).toEqual(['004_campaign_model.sql', '005_campaign_creation.sql', '006_idempotency_keys.sql']);
      expect((await pool.query(`SELECT COUNT(*)::int AS n FROM survey.campaigns`)).rows[0].n).toBe(4);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      await restore();
    }
  });

  it('ne touche pas au schéma public', async () => {
    const before = (await pool.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`)).rows[0].n;
    await restore();
    const after = (await pool.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`)).rows[0].n;
    expect(after).toBe(before);
  });
});

// =================================================================================================
describe('script de publication du questionnaire : idempotence et absence d’activation imprévue', () => {
  const countAll = async () => ({
    campaigns: (await pool.query(`SELECT COUNT(*)::int AS n FROM survey.campaigns`)).rows[0].n as number,
    questionnaires: (await pool.query(`SELECT COUNT(*)::int AS n FROM survey.questionnaires`)).rows[0].n as number,
  });
  const clean = () => pool.query('TRUNCATE survey.questionnaires, survey.campaigns RESTART IDENTITY CASCADE');
  const statusOf = async (id: string) => (await pool.query(`SELECT status, questionnaire_id, questionnaire_version FROM survey.campaigns WHERE id = $1`, [id])).rows[0];

  it('exécution initiale : une campagne, un questionnaire publié et associé, campagne en cours', async () => {
    await clean();
    const first = await seedQuestionnaire(getSurveyPool());
    expect(first).toMatchObject({ created: true, version: 1 });
    expect(await countAll()).toEqual({ campaigns: 1, questionnaires: 1 });
    expect(await statusOf(first.campaignId)).toEqual({ status: 'active', questionnaire_id: first.questionnaireId, questionnaire_version: 1 });
    expect((await pool.query(`SELECT status FROM survey.questionnaires`)).rows[0].status).toBe('published');
  });

  it('deuxième exécution identique : aucun changement, mêmes identifiants, aucune campagne en double', async () => {
    await clean();
    const first = await seedQuestionnaire(getSurveyPool());
    const again = await seedQuestionnaire(getSurveyPool());
    const third = await seedQuestionnaire(getSurveyPool());
    for (const r of [again, third]) expect(r).toEqual({ ...first, created: false });
    expect(await countAll()).toEqual({ campaigns: 1, questionnaires: 1 });
    expect(await statusOf(first.campaignId)).toMatchObject({ status: 'active', questionnaire_id: first.questionnaireId });
  });

  it('ne réactive jamais une campagne terminée, ni ne redémarre un brouillon, lors d’une nouvelle exécution', async () => {
    const admin = await mk('survey_admin');
    await toStatus(admin, seededCampaignId, 'closed');
    const r = await seedQuestionnaire(getSurveyPool());
    expect(r.created).toBe(false);
    expect(await statusOf(seededCampaignId)).toMatchObject({ status: 'closed' });
    expect(await countActive()).toBe(0);
  });

  it('exécution alors qu’une autre campagne est en cours : la nouvelle campagne reste en brouillon, et le reste après une seconde exécution', async () => {
    const admin = await mk('survey_admin');
    const def = { ...QUESTIONNAIRE_V1, campaign_name: 'Seconde campagne publiée' };
    const first = await seedQuestionnaire(getSurveyPool(), def);
    expect(first.created).toBe(true);
    expect(await statusOf(first.campaignId)).toMatchObject({ status: 'draft', questionnaire_id: first.questionnaireId });
    expect(await countActive()).toBe(1);
    const again = await seedQuestionnaire(getSurveyPool(), def);
    expect(again).toEqual({ ...first, created: false });
    expect(await countAll()).toEqual({ campaigns: 2, questionnaires: 2 });
    // Même quand la campagne en cours est terminée, un nouveau passage du script ne démarre rien de lui-même.
    await toStatus(admin, seededCampaignId, 'closed');
    await seedQuestionnaire(getSurveyPool(), def);
    expect(await statusOf(first.campaignId)).toMatchObject({ status: 'draft' });
    expect(await countActive()).toBe(0);
  });

  it('exécution après publication d’une nouvelle version : version 2 ajoutée, campagne inchangée, ré-exécutions sans effet', async () => {
    const before = await statusOf(seededCampaignId);
    const v2 = { ...QUESTIONNAIRE_V1, version: 2 };
    const r = await seedQuestionnaire(getSurveyPool(), v2);
    expect(r).toMatchObject({ created: true, version: 2, campaignId: seededCampaignId });
    expect(await statusOf(seededCampaignId)).toEqual(before); // même statut, même questionnaire et même version 1
    expect(await countAll()).toEqual({ campaigns: 1, questionnaires: 2 });
    expect(await seedQuestionnaire(getSurveyPool(), v2)).toEqual({ ...r, created: false });
    expect((await seedQuestionnaire(getSurveyPool())).created).toBe(false); // la version 1 est toujours reconnue
    expect(await countAll()).toEqual({ campaigns: 1, questionnaires: 2 });
    // Une version 2 au contenu différent de celle déjà publiée est refusée (publication immuable).
    const altered = JSON.parse(JSON.stringify(v2));
    altered.sections[0].questions[0].label = 'Libellé modifié';
    await expect(seedQuestionnaire(getSurveyPool(), altered)).rejects.toThrow(/immutable/);
    expect(await countAll()).toEqual({ campaigns: 1, questionnaires: 2 });
  });

  it('une campagne créée par un administrateur sous le même nom (casse et accents ignorés) reçoit le questionnaire mais n’est PAS démarrée, et n’est pas dupliquée', async () => {
    await clean();
    const c = { id: (await pool.query(`INSERT INTO survey.campaigns (name) VALUES ('ENQUETE VOYAGEURS ET MOBILISATION DES GP') RETURNING id`)).rows[0].id as string };
    const r = await seedQuestionnaire(getSurveyPool());
    expect(r).toMatchObject({ created: true, campaignId: c.id });
    expect(await statusOf(c.id)).toEqual({ status: 'draft', questionnaire_id: r.questionnaireId, questionnaire_version: 1 });
    expect(await countAll()).toEqual({ campaigns: 1, questionnaires: 1 });
    expect(await countActive()).toBe(0);
  });

  it('exécutions simultanées sur une base vide : une seule campagne, un seul questionnaire, un seul « créé »', async () => {
    await clean();
    const rs = await Promise.all([1, 2, 3, 4].map(() => seedQuestionnaire(getSurveyPool())));
    expect(rs.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(rs.map((r) => r.campaignId)).size).toBe(1);
    expect(new Set(rs.map((r) => r.questionnaireId)).size).toBe(1);
    expect(await countAll()).toEqual({ campaigns: 1, questionnaires: 1 });
    expect(await countActive()).toBe(1);
  });

  it('publications simultanées de la même version 2 : une seule ligne, campagne inchangée', async () => {
    const v2 = { ...QUESTIONNAIRE_V1, version: 2 };
    const rs = await Promise.all([1, 2, 3].map(() => seedQuestionnaire(getSurveyPool(), v2)));
    expect(rs.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(rs.map((r) => r.questionnaireId)).size).toBe(1);
    expect(await countAll()).toEqual({ campaigns: 1, questionnaires: 2 });
    expect(await statusOf(seededCampaignId)).toMatchObject({ status: 'active', questionnaire_id: seededQuestionnaireId, questionnaire_version: 1 });
  });

  it('une définition invalide est refusée avant toute écriture', async () => {
    await clean();
    await expect(seedQuestionnaire(getSurveyPool(), { ...QUESTIONNAIRE_V1, sections: [{ ...QUESTIONNAIRE_V1.sections[0], questions: [QUESTIONNAIRE_V1.sections[0].questions[1]] }] } as never)).rejects.toThrow(/Invalid questionnaire definition/);
    expect(await countAll()).toEqual({ campaigns: 0, questionnaires: 0 });
  });
});
