import fs from 'fs';
import path from 'path';
import pool from '../../src/config/database';
import { closeSurveyPool, getSurveyPool } from '../../src/survey/db';
import { checkIsolation, runSurveyMigrations } from '../../src/survey/migrate';
import { createAccount } from '../../src/survey/accounts.service';
import { QUESTIONNAIRE_V1, seedQuestionnaire } from '../../src/survey/questionnaire/seed';
import { SurveyRole } from '../../src/survey/permissions';
import { api, auth, closeDatabase, registerUser, resetData, setupDatabase } from './helpers';

const APP_PASSWORD = 'survey-app-test-pw-9f2c';
const PW = 'Survey-Passw0rd!';
const base = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'survey-conformance.json'), 'utf8')).base;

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
  process.env.SURVEY_JWT_SECRET = 'survey-integration-test-secret-0123456789';
  questionnaireId = (await seedQuestionnaire(getSurveyPool())).questionnaireId;
});

afterAll(async () => {
  await closeSurveyPool();
  await closeDatabase();
});

interface Login { id: string; token: string; email: string }
async function mk(role: SurveyRole, supervisor_id?: string): Promise<Login> {
  counter += 1;
  const email = `${role}${counter}@interview.test`;
  const a = await createAccount({ email, full_name: `Test ${role}`, role, password: PW, supervisor_id }, null);
  await pool.query('UPDATE survey.accounts SET must_change_password = FALSE WHERE id = $1', [a.id]);
  const res = await api().post('/api/v1/survey/auth/login').send({ email, password: PW });
  return { id: a.id, token: res.body.data.token, email };
}
const sAuth = (u: { token: string }) => ({ Authorization: `Bearer ${u.token}` });

/** Corps d'un entretien valide (Q5 = Non), prêt à être modifié. */
function interview(over: Record<string, any> = {}) {
  return {
    questionnaire_id: questionnaireId,
    questionnaire_version: 1,
    consent_given: true,
    consent_text_version: 'consent-v1',
    language: 'fr',
    respondent: { ...base.respondent },
    answers: JSON.parse(JSON.stringify(base.answers)),
    ...over,
  };
}
const withColis = () => {
  const b = interview();
  b.answers.q5 = { selected: ['oui'] };
  b.answers.q6 = { selected: ['souvent'] };
  b.answers.q7 = { selected: ['documents', 'autre'], text: { autre: 'Médicaments' } };
  b.answers.q8 = { selected: ['famille_amis'] };
  b.answers.q14 = { selected: ['oui'] };
  return { ...b, contact: '+221771234567' };
};

describe('questionnaire servi à l\'application', () => {
  it('renvoie le schéma versionné (14 questions, 3 sections, consentement) aux trois rôles', async () => {
    for (const role of ['investigator', 'supervisor', 'survey_admin'] as SurveyRole[]) {
      const u = await mk(role);
      const r = await api().get('/api/v1/survey/questionnaires/active').set(sAuth(u));
      expect(r.status).toBe(200);
      expect(r.body.data.version).toBe(1);
      expect(r.body.data.id).toBe(questionnaireId);
      expect(r.body.data.definition.sections.map((s: any) => s.id)).toEqual(['A', 'B', 'C']);
      expect(r.body.data.definition.sections.flatMap((s: any) => s.questions)).toHaveLength(14);
      expect(r.body.data.definition.consent.version).toBe('consent-v1');
    }
  });

  it('exige une session Enquête (jeton SEN GP ou absence de jeton : 401)', async () => {
    expect((await api().get('/api/v1/survey/questionnaires/active')).status).toBe(401);
    const user = await registerUser('expediteur');
    expect((await api().get('/api/v1/survey/questionnaires/active').set(auth(user))).status).toBe(401);
  });

  it('répond 404 quand aucune campagne active n\'a de questionnaire publié', async () => {
    const inv = await mk('investigator');
    await pool.query(`UPDATE survey.campaigns SET status = 'closed'`);
    expect((await api().get('/api/v1/survey/questionnaires/active').set(sAuth(inv))).status).toBe(404);
  });
});

describe('enregistrement d\'un entretien', () => {
  it('enregistre un entretien valide avec consentement, version du questionnaire et enquêteur du jeton', async () => {
    const inv = await mk('investigator');
    const res = await api().post('/api/v1/survey/responses').set(sAuth(inv)).send(interview());
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('submitted');
    const row = (await pool.query('SELECT * FROM survey.responses WHERE id = $1', [res.body.data.id])).rows[0];
    expect(row.investigator_id).toBe(inv.id);
    expect(row.questionnaire_id).toBe(questionnaireId);
    expect(row.questionnaire_version).toBe(1);
    expect(row.consent_given).toBe(true);
    expect(row.consent_text_version).toBe('consent-v1');
    expect(row.consent_at).toBeTruthy();
    expect(row.submitted_at).toBeTruthy();
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM survey.answers WHERE response_id = $1', [row.id])).rows[0].n).toBe(11);
  });

  it('l\'enquêteur est celui du jeton : aucun champ du corps ne peut le remplacer', async () => {
    const a = await mk('investigator');
    const b = await mk('investigator');
    const res = await api().post('/api/v1/survey/responses').set(sAuth(a))
      .send({ ...interview(), investigator_id: b.id, status: 'valid', created_by: b.id });
    expect(res.status).toBe(201);
    const row = (await pool.query('SELECT investigator_id, status FROM survey.responses WHERE id = $1', [res.body.data.id])).rows[0];
    expect(row.investigator_id).toBe(a.id);
    expect(row.status).toBe('submitted');
    expect((await api().get('/api/v1/survey/responses').set(sAuth(b))).body.data).toEqual([]);
  });

  it('enregistre Q6 à Q8 et le contact quand les réponses les rendent applicables', async () => {
    const inv = await mk('investigator');
    const res = await api().post('/api/v1/survey/responses').set(sAuth(inv)).send(withColis());
    expect(res.status).toBe(201);
    const n = (await pool.query('SELECT COUNT(*)::int AS n FROM survey.answers WHERE response_id = $1', [res.body.data.id])).rows[0].n;
    expect(n).toBe(14);
    const q7 = (await pool.query(`SELECT value FROM survey.answers WHERE response_id = $1 AND question_key = 'q7'`, [res.body.data.id])).rows[0].value;
    expect(q7).toEqual({ selected: ['documents', 'autre'], text: { autre: 'Médicaments' } });
  });

  it('garde identité et contact SÉPARÉS des réponses', async () => {
    const inv = await mk('investigator');
    const res = await api().post('/api/v1/survey/responses').set(sAuth(inv)).send(withColis());
    const id = res.body.data.id;
    const ident = (await pool.query('SELECT first_name, last_name FROM survey.respondent_identity WHERE response_id = $1', [id])).rows[0];
    expect(ident).toEqual({ first_name: 'Awa', last_name: 'Diop' });
    const contact = (await pool.query('SELECT contact_kind, contact_value FROM survey.respondent_contacts WHERE response_id = $1', [id])).rows[0];
    expect(contact).toEqual({ contact_kind: 'phone', contact_value: '+221771234567' });
    // Ni dans les réponses, ni dans la ligne de réponse.
    const answersDump = JSON.stringify((await pool.query('SELECT * FROM survey.answers WHERE response_id = $1', [id])).rows);
    const responseDump = JSON.stringify((await pool.query('SELECT * FROM survey.responses WHERE id = $1', [id])).rows);
    for (const secret of ['Awa', 'Diop', '221771234567']) {
      expect(answersDump).not.toContain(secret);
      expect(responseDump).not.toContain(secret);
    }
  });

  it('n\'enregistre pas de contact quand il est vide ou que Q14 = Non', async () => {
    const inv = await mk('investigator');
    const res = await api().post('/api/v1/survey/responses').set(sAuth(inv)).send(interview());
    expect((await pool.query('SELECT 1 FROM survey.respondent_contacts WHERE response_id = $1', [res.body.data.id])).rowCount).toBe(0);
    const b = withColis();
    b.contact = '';
    const r2 = await api().post('/api/v1/survey/responses').set(sAuth(inv)).send(b);
    expect(r2.status).toBe(201);
    expect((await pool.query('SELECT 1 FROM survey.respondent_contacts WHERE response_id = $1', [r2.body.data.id])).rowCount).toBe(0);
  });

  it('l\'API ne ressort ni l\'identité ni le contact du répondant', async () => {
    const inv = await mk('investigator');
    const created = await api().post('/api/v1/survey/responses').set(sAuth(inv)).send(withColis());
    const one = await api().get(`/api/v1/survey/responses/${created.body.data.id}`).set(sAuth(inv));
    const list = await api().get('/api/v1/survey/responses').set(sAuth(inv));
    for (const body of [JSON.stringify(created.body), JSON.stringify(one.body), JSON.stringify(list.body)]) {
      for (const secret of ['Awa', 'Diop', '221771234567']) expect(body).not.toContain(secret);
    }
    expect(one.body.data.answers.q5).toEqual({ selected: ['oui'] });
  });

  it('est idempotent sur client_uuid et refuse celui d\'un autre enquêteur', async () => {
    const a = await mk('investigator');
    const b = await mk('investigator');
    const client_uuid = '22222222-2222-4222-8222-222222222222';
    const first = await api().post('/api/v1/survey/responses').set(sAuth(a)).send(interview({ client_uuid }));
    const again = await api().post('/api/v1/survey/responses').set(sAuth(a)).send(interview({ client_uuid }));
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body.data.id).toBe(first.body.data.id);
    expect((await api().post('/api/v1/survey/responses').set(sAuth(b)).send(interview({ client_uuid }))).status).toBe(409);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM survey.responses')).rows[0].n).toBe(1);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM survey.respondent_identity')).rows[0].n).toBe(1);
  });

  it('journalise la soumission sans nom ni contact', async () => {
    const inv = await mk('investigator');
    await api().post('/api/v1/survey/responses').set(sAuth(inv)).send(withColis());
    const rows = (await pool.query(`SELECT metadata, target_id FROM survey.audit_log WHERE action = 'response.submitted'`)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toEqual({ questionnaire_version: 1 });
    expect(JSON.stringify(rows)).not.toMatch(/Awa|Diop|221771234567/);
  });
});

describe('consentement', () => {
  it('refuse un entretien sans consentement explicite, sans rien enregistrer', async () => {
    const inv = await mk('investigator');
    for (const body of [
      interview({ consent_given: false }),
      interview({ consent_given: 'true' }),
      (() => { const b: any = interview(); delete b.consent_given; return b; })(),
      (() => { const b: any = interview(); delete b.consent_text_version; return b; })(),
    ]) {
      expect((await api().post('/api/v1/survey/responses').set(sAuth(inv)).send(body)).status).toBe(400);
    }
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM survey.responses')).rows[0].n).toBe(0);
  });

  it('refuse une version de texte de consentement qui n\'est pas celle du questionnaire', async () => {
    const inv = await mk('investigator');
    const r = await api().post('/api/v1/survey/responses').set(sAuth(inv)).send(interview({ consent_text_version: 'consent-v0' }));
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/consent text version/i);
  });
});

describe('validation côté serveur', () => {
  it('signale les questions obligatoires manquantes, sans rien enregistrer (transaction)', async () => {
    const inv = await mk('investigator');
    const b = interview();
    delete b.answers.q3;
    delete b.answers.q11;
    b.respondent.first_name = '';
    const r = await api().post('/api/v1/survey/responses').set(sAuth(inv)).send(b);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('VALIDATION_FAILED');
    const fields = r.body.errors.map((e: any) => `${e.field}|${e.code}`).sort();
    expect(fields).toEqual(['answers.q11|required', 'answers.q3|required', 'respondent.first_name|required']);
    for (const t of ['responses', 'answers', 'respondent_identity']) {
      expect((await pool.query(`SELECT COUNT(*)::int AS n FROM survey.${t}`)).rows[0].n).toBe(0);
    }
  });

  it('ne force pas les questions facultatives ni le contact', async () => {
    const inv = await mk('investigator');
    const b = interview();
    for (const q of ['q1', 'q2', 'q10', 'q13']) delete b.answers[q];
    b.answers.q14 = { selected: ['oui'] };
    const r = await api().post('/api/v1/survey/responses').set(sAuth(inv)).send(b);
    expect(r.status).toBe(201);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM survey.answers WHERE response_id = $1', [r.body.data.id])).rows[0].n).toBe(7);
  });

  it('refuse les réponses Q6 à Q8 quand Q5 = Non, et le contact quand Q14 = Non', async () => {
    const inv = await mk('investigator');
    const b = interview();
    b.answers.q6 = { selected: ['parfois'] };
    const r = await api().post('/api/v1/survey/responses').set(sAuth(inv)).send({ ...b, contact: '+221771234567' });
    expect(r.status).toBe(400);
    expect(r.body.errors.map((e: any) => `${e.field}|${e.code}`).sort()).toEqual(['answers.q6|not_applicable', 'contact|not_applicable']);
  });

  it('exige Q6 à Q8 quand Q5 = Oui', async () => {
    const inv = await mk('investigator');
    const b = interview();
    b.answers.q5 = { selected: ['oui'] };
    const r = await api().post('/api/v1/survey/responses').set(sAuth(inv)).send(b);
    expect(r.body.errors.map((e: any) => e.field).sort()).toEqual(['answers.q6', 'answers.q7', 'answers.q8']);
  });

  it('refuse un questionnaire inconnu, non publié ou une version qui ne correspond pas', async () => {
    const inv = await mk('investigator');
    expect((await api().post('/api/v1/survey/responses').set(sAuth(inv)).send(interview({ questionnaire_id: '00000000-0000-4000-8000-000000000000' }))).status).toBe(400);
    const draft = (await pool.query(
      `INSERT INTO survey.questionnaires (campaign_id, version, status, definition)
       SELECT campaign_id, 9, 'draft', definition FROM survey.questionnaires LIMIT 1 RETURNING id`
    )).rows[0].id;
    expect((await api().post('/api/v1/survey/responses').set(sAuth(inv)).send(interview({ questionnaire_id: draft }))).status).toBe(400);
    expect((await api().post('/api/v1/survey/responses').set(sAuth(inv)).send(interview({ questionnaire_version: 2 }))).status).toBe(400);
    expect((await api().post('/api/v1/survey/responses').set(sAuth(inv)).send((() => { const b: any = interview(); delete b.questionnaire_id; return b; })())).status).toBe(400);
  });

  it('seuls les enquêteurs enregistrent un entretien', async () => {
    const sup = await mk('supervisor');
    const admin = await mk('survey_admin');
    expect((await api().post('/api/v1/survey/responses').set(sAuth(sup)).send(interview())).status).toBe(403);
    expect((await api().post('/api/v1/survey/responses').set(sAuth(admin)).send(interview())).status).toBe(403);
  });
});

describe('version du questionnaire conservée', () => {
  it('chaque réponse garde la version utilisée ; une version 2 publiée plus tard n\'est pas servie à la campagne en cours', async () => {
    const inv = await mk('investigator');
    const r1 = await api().post('/api/v1/survey/responses').set(sAuth(inv)).send(interview());
    // Publication d'une version 2 (même contenu, version suivante) : c'est la voie normale d'évolution.
    const v2 = { ...JSON.parse(JSON.stringify(QUESTIONNAIRE_V1)), version: 2 };
    const seeded = await seedQuestionnaire(getSurveyPool(), v2);
    expect(seeded.created).toBe(true);
    // Depuis la migration 004, la campagne en cours garde le questionnaire qui lui est associé (version 1) :
    // la version 2 ne lui est ni servie ni acceptée. Elle sert à une NOUVELLE campagne (voir survey-campaign-model.test.ts).
    const active = await api().get('/api/v1/survey/questionnaires/active').set(sAuth(inv));
    expect(active.body.data.version).toBe(1);
    expect(active.body.data.id).toBe(questionnaireId);
    const refused = await api().post('/api/v1/survey/responses').set(sAuth(inv))
      .send(interview({ questionnaire_id: seeded.questionnaireId, questionnaire_version: 2 }));
    expect(refused.status).toBe(400);
    const r2 = await api().post('/api/v1/survey/responses').set(sAuth(inv)).send(interview());
    expect(r2.status).toBe(201);
    const rows = (await pool.query('SELECT id, questionnaire_version, questionnaire_id FROM survey.responses ORDER BY created_at')).rows;
    expect(rows.map((x: any) => x.questionnaire_version)).toEqual([1, 1]);
    for (const row of rows) expect(row.questionnaire_id).toBe(questionnaireId);
    expect(r1.body.data.questionnaire_version).toBe(1);
  });

  it('une version publiée est immuable (base et commande de publication)', async () => {
    const changed = JSON.parse(JSON.stringify(QUESTIONNAIRE_V1));
    changed.sections[0].questions[0].label = 'Quel âge avez-vous réellement ?';
    await expect(seedQuestionnaire(getSurveyPool(), changed)).rejects.toThrow(/immutable/);
    await expect(
      getSurveyPool().query(`UPDATE survey.questionnaires SET definition = '{}'::jsonb WHERE id = $1`, [questionnaireId])
    ).rejects.toThrow(/immutable/);
    // Republier le même contenu ne change rien.
    expect((await seedQuestionnaire(getSurveyPool())).created).toBe(false);
  });
});

describe('cloisonnement entre enquêteurs', () => {
  it('un enquêteur ne lit pas les réponses d\'un autre, y compris le détail avec ses réponses', async () => {
    const sup = await mk('supervisor');
    const a = await mk('investigator', sup.id);
    const b = await mk('investigator', sup.id);
    const created = await api().post('/api/v1/survey/responses').set(sAuth(a)).send(withColis());
    const id = created.body.data.id;
    const other = await api().get(`/api/v1/survey/responses/${id}`).set(sAuth(b));
    expect(other.status).toBe(404);
    expect(JSON.stringify(other.body)).not.toMatch(/q7|documents|selected/);
    expect((await api().get('/api/v1/survey/responses').set(sAuth(b))).body.data).toEqual([]);
    const mine = await api().get(`/api/v1/survey/responses/${id}`).set(sAuth(a));
    expect(mine.status).toBe(200);
    expect(Object.keys(mine.body.data.answers)).toHaveLength(14);
    // Le superviseur de l'équipe lit ; un superviseur d'une autre équipe non.
    expect((await api().get(`/api/v1/survey/responses/${id}`).set(sAuth(sup))).status).toBe(200);
    const otherSup = await mk('supervisor');
    expect((await api().get(`/api/v1/survey/responses/${id}`).set(sAuth(otherSup))).status).toBe(404);
  });

  it('les nouvelles tables restent hors de portée du rôle restreint côté application SEN GP', async () => {
    const results = await checkIsolation(surveyUrl);
    expect(results.filter((r) => !r.ok)).toEqual([]);
    await expect(getSurveyPool().query('SELECT * FROM public.users')).rejects.toMatchObject({ code: '42501' });
  });
});
