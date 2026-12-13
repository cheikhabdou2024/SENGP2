import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import pool from '../../src/config/database';
import { closeSurveyPool, getSurveyPool } from '../../src/survey/db';
import { runSurveyMigrations } from '../../src/survey/migrate';
import { createAccount } from '../../src/survey/accounts.service';
import { SURVEY_AUDIENCE, SURVEY_ISSUER } from '../../src/survey/config';
import { seedQuestionnaire } from '../../src/survey/questionnaire/seed';
import { SurveyRole } from '../../src/survey/permissions';
import { api, closeDatabase, resetData, setupDatabase } from './helpers';

/**
 * Autorisations côté serveur des deux seuls points d'accès lus par le tableau de bord administrateur :
 * GET /accounts et GET /responses. Appels directs (sans passer par l'interface), avec chaque rôle.
 */
const APP_PASSWORD = 'survey-app-test-pw-9f2c';
const PW = 'Survey-Passw0rd!';
const base = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'survey-conformance.json'), 'utf8')).base;
const SECRET = 'survey-integration-test-secret-0123456789';
let surveyUrl = '';
let questionnaireId = '';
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
beforeEach(async () => {
  await resetData();
  await pool.query('TRUNCATE survey.accounts, survey.responses, survey.audit_log, survey.questionnaires, survey.campaigns RESTART IDENTITY CASCADE');
  process.env.SURVEY_DATABASE_URL = surveyUrl;
  process.env.SURVEY_JWT_SECRET = SECRET;
  questionnaireId = (await seedQuestionnaire(getSurveyPool())).questionnaireId;
});
afterAll(async () => {
  await closeSurveyPool();
  await closeDatabase();
});

interface Login { id: string; token: string }
async function mk(role: SurveyRole, supervisor_id?: string): Promise<Login> {
  counter += 1;
  const email = `${role}${counter}@dash.test`;
  const a = await createAccount({ email, full_name: `Nom Secret ${counter}`, role, password: PW, supervisor_id }, null);
  await pool.query('UPDATE survey.accounts SET must_change_password = FALSE WHERE id = $1', [a.id]);
  const res = await api().post('/api/v1/survey/auth/login').send({ email, password: PW });
  return { id: a.id, token: res.body.data.token };
}
const H = (u: { token: string }) => ({ Authorization: `Bearer ${u.token}` });
const interview = (over: Record<string, any> = {}) => ({
  questionnaire_id: questionnaireId, questionnaire_version: 1, consent_given: true, consent_text_version: 'consent-v1', language: 'fr',
  client_uuid: crypto.randomUUID(), respondent: { first_name: 'Prénom-Confidentiel', last_name: 'Nom-Confidentiel' },
  answers: JSON.parse(JSON.stringify(base.answers)), ...over,
});
async function submit(u: Login) {
  const r = await api().post('/api/v1/survey/responses').set(H(u)).send(interview());
  expect([200, 201]).toContain(r.status);
  return r.body.data.id as string;
}

async function world() {
  const admin = await mk('survey_admin');
  const supA = await mk('supervisor');
  const supB = await mk('supervisor');
  const invA = await mk('investigator', supA.id);
  const invB = await mk('investigator', supB.id);
  const ra = await submit(invA);
  const rb = await submit(invB);
  return { admin, supA, supB, invA, invB, ra, rb };
}

describe('tableau de bord administrateur : autorisations des points d\'accès lus', () => {
  it('sans jeton, avec un jeton illisible, forgé ou d\'une autre audience : 401 sur les deux points d\'accès', async () => {
    const { admin } = await world();
    const forged = jwt.sign({ id: admin.id, role: 'survey_admin', tv: 0 }, 'autre-secret-autre-secret-autre-secret-00', { audience: SURVEY_AUDIENCE, issuer: SURVEY_ISSUER });
    const wrongAud = jwt.sign({ id: admin.id, role: 'survey_admin', tv: 0 }, SECRET, { audience: 'sengp', issuer: SURVEY_ISSUER });
    for (const p of ['/api/v1/survey/accounts', '/api/v1/survey/responses']) {
      expect((await api().get(p)).status).toBe(401);
      expect((await api().get(p).set({ Authorization: 'Bearer nimportequoi' })).status).toBe(401);
      expect((await api().get(p).set({ Authorization: `Bearer ${forged}` })).status).toBe(401);
      expect((await api().get(p).set({ Authorization: `Bearer ${wrongAud}` })).status).toBe(401);
    }
  });

  it('enquêteur : /accounts est interdit (403), /responses ne renvoie que ses propres entretiens', async () => {
    const { invA, ra } = await world();
    expect((await api().get('/api/v1/survey/accounts').set(H(invA))).status).toBe(403);
    const r = await api().get('/api/v1/survey/responses').set(H(invA));
    expect(r.status).toBe(200);
    expect(r.body.data.map((x: any) => x.id)).toEqual([ra]);
    expect(r.body.data.every((x: any) => x.investigator_id === invA.id)).toBe(true);
  });

  it('superviseur : uniquement les comptes et entretiens de son équipe', async () => {
    const { supA, invA, ra } = await world();
    const acc = await api().get('/api/v1/survey/accounts').set(H(supA));
    expect(acc.status).toBe(200);
    expect(acc.body.data.map((a: any) => a.id)).toEqual([invA.id]);
    const r = await api().get('/api/v1/survey/responses').set(H(supA));
    expect(r.body.data.map((x: any) => x.id)).toEqual([ra]);
  });

  it('administrateur : tous les comptes et tous les entretiens', async () => {
    const { admin, ra, rb } = await world();
    const acc = await api().get('/api/v1/survey/accounts').set(H(admin));
    expect(acc.status).toBe(200);
    expect(acc.body.data).toHaveLength(5);
    const r = await api().get('/api/v1/survey/responses').set(H(admin));
    expect(r.body.data.map((x: any) => x.id).sort()).toEqual([ra, rb].sort());
  });

  it('un jeton valide d\'un rôle ne gagne pas de droits en changeant le rôle réclamé', async () => {
    const { invA } = await world();
    const lie = jwt.sign({ id: invA.id, role: 'survey_admin', tv: 0 }, SECRET, { audience: SURVEY_AUDIENCE, issuer: SURVEY_ISSUER });
    // Le rôle réel du compte fait foi : le jeton « menteur » est refusé.
    expect((await api().get('/api/v1/survey/accounts').set({ Authorization: `Bearer ${lie}` })).status).toBe(401);
    expect((await api().get('/api/v1/survey/responses').set({ Authorization: `Bearer ${lie}` })).status).toBe(401);
  });

  it('un compte suspendu perd l\'accès immédiatement', async () => {
    const { admin, invA } = await world();
    await pool.query("UPDATE survey.accounts SET status = 'suspended', token_version = token_version + 1 WHERE id = $1", [invA.id]);
    expect((await api().get('/api/v1/survey/responses').set(H(invA))).status).toBe(401);
    expect((await api().get('/api/v1/survey/accounts').set(H(admin))).status).toBe(200);
  });

  it('seuls les champs prévus sont renvoyés : ni secret, ni identité ni contact ni réponses, quel que soit le rôle', async () => {
    const { admin, supA, invA } = await world();
    const ACCOUNT_KEYS = ['id', 'email', 'full_name', 'phone', 'role', 'status', 'supervisor_id', 'zone', 'must_change_password', 'last_login_at', 'created_at'].sort();
    const RESPONSE_KEYS = ['id', 'client_uuid', 'campaign_id', 'questionnaire_id', 'questionnaire_version', 'investigator_id', 'status', 'consent_given', 'consent_text_version', 'consent_at', 'language', 'approx_zone', 'submitted_at', 'created_at'].sort();
    for (const u of [admin, supA, invA]) {
      const acc = await api().get('/api/v1/survey/accounts').set(H(u));
      if (acc.status === 200) for (const row of acc.body.data) expect(Object.keys(row).sort()).toEqual(ACCOUNT_KEYS);
      const resp = await api().get('/api/v1/survey/responses').set(H(u));
      expect(resp.status).toBe(200);
      expect(resp.body.data.length).toBeGreaterThan(0);
      for (const row of resp.body.data) expect(Object.keys(row).sort()).toEqual(RESPONSE_KEYS);
      expect(JSON.stringify([acc.body, resp.body])).not.toMatch(/Prénom-Confidentiel|Nom-Confidentiel/);
    }
  });

  it('la pagination est bornée : limite 1 à 100, décalage positif ; sans troncature silencieuse', async () => {
    const { admin, invA } = await world();
    for (let i = 0; i < 3; i++) await submit(invA);
    for (const q of ['limit=0', 'limit=101', 'limit=abc', 'offset=-1']) {
      expect((await api().get(`/api/v1/survey/responses?${q}`).set(H(admin))).status).toBe(400);
    }
    const p1 = await api().get('/api/v1/survey/responses?limit=2&offset=0').set(H(admin));
    const p2 = await api().get('/api/v1/survey/responses?limit=2&offset=2').set(H(admin));
    const p3 = await api().get('/api/v1/survey/responses?limit=2&offset=4').set(H(admin));
    const ids = [...p1.body.data, ...p2.body.data, ...p3.body.data].map((x: any) => x.id);
    expect(ids).toHaveLength(5); // 2 + 3 entretiens, sans doublon ni oubli
    expect(new Set(ids).size).toBe(5);
  });

  it('le tableau de bord ne peut ni créer ni modifier : les écritures restent réservées à leur rôle', async () => {
    const { admin, supA } = await world();
    expect((await api().post('/api/v1/survey/accounts').set(H(supA)).send({ email: 'x@x.test', full_name: 'X', role: 'investigator' })).status).toBe(403);
    expect((await api().post('/api/v1/survey/responses').set(H(admin)).send(interview())).status).toBe(403);
  });
});
