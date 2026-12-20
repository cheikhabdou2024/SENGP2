import jwt from 'jsonwebtoken';
import { checkIsolation } from './../../src/survey/migrate';
import { getSurveyPool } from '../../src/survey/db';
import { SurveyRole } from '../../src/survey/permissions';
import { QUESTIONNAIRE_V1 } from '../../src/survey/questionnaire/seed';
import { api, appUrl, closeAll, resetData, resetSurveyDatabase, seed, SURVEY_SECRET } from './harness';
import { API, interviewBody, mk, NIL_UUID, restoreAppEnv, sAuth, sql } from './helpers';

let questionnaireId = '';

beforeAll(resetSurveyDatabase);
beforeEach(async () => {
  await resetData();
  restoreAppEnv();
  questionnaireId = (await seed()).questionnaireId;
});
afterAll(closeAll);

const interview = (over: Record<string, any> = {}) => interviewBody(questionnaireId, over);
const withColis = () => {
  const b = interview();
  b.answers.q5 = { selected: ['oui'] };
  b.answers.q6 = { selected: ['souvent'] };
  b.answers.q7 = { selected: ['documents', 'autre'], text: { autre: 'Médicaments' } };
  b.answers.q8 = { selected: ['famille_amis'] };
  b.answers.q14 = { selected: ['oui'] };
  return { ...b, contact: '+221771234567' };
};
const post = (u: { token: string }, body: object) => api().post(`${API}/responses`).set(sAuth(u)).send(body);

describe('questionnaire servi à l\'application', () => {
  it('renvoie le schéma versionné (14 questions, 3 sections, consentement) aux trois rôles', async () => {
    for (const role of ['investigator', 'supervisor', 'survey_admin'] as SurveyRole[]) {
      const u = await mk(role);
      const r = await api().get(`${API}/questionnaires/active`).set(sAuth(u));
      expect(r.status).toBe(200);
      expect(r.body.data.version).toBe(1);
      expect(r.body.data.id).toBe(questionnaireId);
      expect(r.body.data.definition.sections.map((s: any) => s.id)).toEqual(['A', 'B', 'C']);
      expect(r.body.data.definition.sections.flatMap((s: any) => s.questions)).toHaveLength(14);
      expect(r.body.data.definition.consent.version).toBe('consent-v1');
    }
  });

  it('exige une session Enquête (absence de jeton ou jeton SEN GP : 401)', async () => {
    expect((await api().get(`${API}/questionnaires/active`)).status).toBe(401);
    const sengp = jwt.sign({ id: NIL_UUID, userId: NIL_UUID, user_type: 'expediteur' }, process.env.JWT_SECRET as string);
    expect((await api().get(`${API}/questionnaires/active`).set({ Authorization: `Bearer ${sengp}` })).status).toBe(401);
    const wrongAudience = jwt.sign({ sub: NIL_UUID, role: 'investigator', tv: 0 }, SURVEY_SECRET, { audience: 'sengp', issuer: 'sengp-survey' });
    expect((await api().get(`${API}/questionnaires/active`).set({ Authorization: `Bearer ${wrongAudience}` })).status).toBe(401);
  });

  it('répond 404 quand aucune campagne active n\'a de questionnaire publié', async () => {
    const inv = await mk('investigator');
    await sql(`UPDATE survey.campaigns SET status = 'closed'`);
    const r = await api().get(`${API}/questionnaires/active`).set(sAuth(inv));
    expect(r.status).toBe(404);
    expect(r.body.error).toBe(r.body.message);
  });
});

describe('enregistrement d\'un entretien', () => {
  it('enregistre un entretien valide avec consentement, version du questionnaire et enquêteur du jeton', async () => {
    const inv = await mk('investigator');
    const res = await post(inv, interview());
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('submitted');
    const row = (await sql('SELECT * FROM survey.responses WHERE id = $1', [res.body.data.id])).rows[0];
    expect(row.investigator_id).toBe(inv.id);
    expect(row.questionnaire_id).toBe(questionnaireId);
    expect(row.questionnaire_version).toBe(1);
    expect(row.consent_given).toBe(true);
    expect(row.consent_text_version).toBe('consent-v1');
    expect(row.consent_at).toBeTruthy();
    expect(row.submitted_at).toBeTruthy();
    expect((await sql('SELECT COUNT(*)::int AS n FROM survey.answers WHERE response_id = $1', [row.id])).rows[0].n).toBe(11);
  });

  it('remet la référence d\'effacement UNE seule fois (8 groupes de 4 hex) et ne stocke que son empreinte', async () => {
    const inv = await mk('investigator');
    const client_uuid = '33333333-3333-4333-8333-333333333333';
    const body = interview({ client_uuid });
    const res = await post(inv, body);
    expect(res.status).toBe(201);
    const ref: string = res.body.data.erasure_reference;
    expect(ref).toMatch(/^v1-[0-9a-f]{4}(-[0-9a-f]{4}){7}$/);
    expect(ref.split('-')).toHaveLength(9);
    // Deux entretiens : deux références distinctes.
    const other = await post(inv, interview());
    expect(other.body.data.erasure_reference).toMatch(/^v1-[0-9a-f]{4}(-[0-9a-f]{4}){7}$/);
    expect(other.body.data.erasure_reference).not.toBe(ref);
    // Rejeu : pas de seconde remise ; la liste ne la montre pas non plus.
    const again = await post(inv, body);
    expect(again.status).toBe(200);
    expect(again.body.data.erasure_reference).toBe(ref);
    const list = await api().get(`${API}/responses`).set(sAuth(inv));
    expect(JSON.stringify(list.body)).not.toMatch(/erasure/);
    // En base : empreinte seulement (jamais la référence ni sa forme hexadécimale brute).
    const hmac = (await sql('SELECT erasure_ref_hmac FROM survey.responses WHERE id = $1', [res.body.data.id])).rows[0].erasure_ref_hmac as Buffer;
    expect(hmac).toHaveLength(32);
    expect(hmac.toString('hex')).not.toBe(ref.replace(/-/g, ''));
    const dump = JSON.stringify((await sql('SELECT * FROM survey.responses')).rows) + JSON.stringify((await sql('SELECT * FROM survey.audit_log')).rows);
    expect(dump).not.toContain(ref);
    expect(dump).not.toContain(ref.replace(/-/g, ''));
  });

  it('l\'enquêteur est celui du jeton : aucun champ du corps ne peut le remplacer', async () => {
    const a = await mk('investigator');
    const b = await mk('investigator');
    const res = await post(a, { ...interview(), investigator_id: b.id, status: 'valid', created_by: b.id });
    expect(res.status).toBe(201);
    const row = (await sql('SELECT investigator_id, status FROM survey.responses WHERE id = $1', [res.body.data.id])).rows[0];
    expect(row.investigator_id).toBe(a.id);
    expect(row.status).toBe('submitted');
    expect((await api().get(`${API}/responses`).set(sAuth(b))).body.data).toEqual([]);
  });

  it('enregistre Q6 à Q8 et le contact quand les réponses les rendent applicables', async () => {
    const inv = await mk('investigator');
    const res = await post(inv, withColis());
    expect(res.status).toBe(201);
    const n = (await sql('SELECT COUNT(*)::int AS n FROM survey.answers WHERE response_id = $1', [res.body.data.id])).rows[0].n;
    expect(n).toBe(14);
    const q7 = (await sql(`SELECT value FROM survey.answers WHERE response_id = $1 AND question_key = 'q7'`, [res.body.data.id])).rows[0].value;
    expect(q7).toEqual({ selected: ['documents', 'autre'], text: { autre: 'Médicaments' } });
  });

  it('garde identité et contact SÉPARÉS des réponses', async () => {
    const inv = await mk('investigator');
    const res = await post(inv, withColis());
    const id = res.body.data.id;
    const ident = (await sql('SELECT first_name, last_name FROM survey.respondent_identity WHERE response_id = $1', [id])).rows[0];
    expect(ident).toEqual({ first_name: 'Awa', last_name: 'Diop' });
    const contact = (await sql('SELECT contact_kind, contact_value FROM survey.respondent_contacts WHERE response_id = $1', [id])).rows[0];
    expect(contact).toEqual({ contact_kind: 'phone', contact_value: '+221771234567' });
    // Ni dans les réponses, ni dans la ligne de réponse.
    const answersDump = JSON.stringify((await sql('SELECT * FROM survey.answers WHERE response_id = $1', [id])).rows);
    const responseDump = JSON.stringify((await sql('SELECT * FROM survey.responses WHERE id = $1', [id])).rows);
    for (const secret of ['Awa', 'Diop', '221771234567']) {
      expect(answersDump).not.toContain(secret);
      expect(responseDump).not.toContain(secret);
    }
  });

  it('n\'enregistre pas de contact quand il est vide ou que Q14 = Non', async () => {
    const inv = await mk('investigator');
    const res = await post(inv, interview());
    expect((await sql('SELECT 1 FROM survey.respondent_contacts WHERE response_id = $1', [res.body.data.id])).rowCount).toBe(0);
    const b = withColis();
    b.contact = '';
    const r2 = await post(inv, b);
    expect(r2.status).toBe(201);
    expect((await sql('SELECT 1 FROM survey.respondent_contacts WHERE response_id = $1', [r2.body.data.id])).rowCount).toBe(0);
  });

  it('l\'API ne ressort ni l\'identité ni le contact du répondant (création, liste) ; la lecture par identifiant n\'existe plus', async () => {
    const inv = await mk('investigator');
    const created = await post(inv, withColis());
    const one = await api().get(`${API}/responses/${created.body.data.id}`).set(sAuth(inv));
    expect(one.status).toBe(404);
    const list = await api().get(`${API}/responses`).set(sAuth(inv));
    expect(list.body.data).toHaveLength(1);
    for (const body of [JSON.stringify(created.body), JSON.stringify(one.body), JSON.stringify(list.body)]) {
      for (const secret of ['Awa', 'Diop', '221771234567']) expect(body).not.toContain(secret);
    }
    expect(JSON.stringify(list.body)).not.toMatch(/"answers"|"q5"/);
  });

  it('exige une identité de reprise et une référence d’effacement côté client', async () => {
    const inv = await mk('investigator');
    const missingClient = interview() as Record<string, any>;
    delete missingClient.client_uuid;
    const missingReference = interview() as Record<string, any>;
    delete missingReference.erasure_reference;
    expect((await post(inv, missingClient)).status).toBe(400);
    expect((await post(inv, missingReference)).status).toBe(400);
    expect((await sql('SELECT count(*)::int n FROM survey.responses')).rows[0].n).toBe(0);
  });

  it('est idempotent sur client_uuid et refuse celui d\'un autre enquêteur', async () => {
    const a = await mk('investigator');
    const b = await mk('investigator');
    const client_uuid = '22222222-2222-4222-8222-222222222222';
    const body = interview({ client_uuid });
    const first = await post(a, body);
    const again = await post(a, body);
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body.data.id).toBe(first.body.data.id);
    expect((await post(a, { ...body, respondent: { first_name: 'Different', last_name: 'Respondent' } })).status).toBe(409);
    expect((await post(b, body)).status).toBe(409);
    expect((await sql('SELECT COUNT(*)::int AS n FROM survey.responses')).rows[0].n).toBe(1);
    expect((await sql('SELECT COUNT(*)::int AS n FROM survey.respondent_identity')).rows[0].n).toBe(1);
  });

  it('journalise la soumission sans nom, contact, référence d\'effacement ni adresse IP', async () => {
    const inv = await mk('investigator');
    const res = await post(inv, withColis());
    const rows = (await sql(`SELECT metadata, target_id, ip FROM survey.audit_log WHERE action = 'response.submitted'`)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toEqual({ questionnaire_version: 1 });
    expect(rows[0].ip).toBeNull();
    expect(JSON.stringify(rows)).not.toMatch(/Awa|Diop|221771234567/);
    expect(JSON.stringify(rows)).not.toContain(res.body.data.erasure_reference);
  });
});

describe('consentement', () => {
  it('refuse un entretien sans consentement explicite, sans rien enregistrer', async () => {
    const inv = await mk('investigator');
    for (const body of [
      interview({ consent_given: false }),
      interview({ consent_given: 'true' }),
      interview({ consent_given: 1 }),
      (() => { const b: any = interview(); delete b.consent_given; return b; })(),
      (() => { const b: any = interview(); delete b.consent_text_version; return b; })(),
    ]) {
      expect((await post(inv, body)).status).toBe(400);
    }
    expect((await sql('SELECT COUNT(*)::int AS n FROM survey.responses')).rows[0].n).toBe(0);
  });

  it('plus de mode « consentement seul » : questionnaire_id et réponses sont obligatoires, rien n\'est enregistré', async () => {
    const inv = await mk('investigator');
    for (const body of [
      { consent_given: true, consent_text_version: 'consent-v1' },
      { consent_given: true, consent_text_version: 'consent-v1', questionnaire_id: questionnaireId },
      interview({ answers: {} }),
      interview({ answers: [] }),
      interview({ answers: 'x' }),
      (() => { const b: any = interview(); delete b.answers; return b; })(),
    ]) {
      const r = await post(inv, body);
      expect(r.status).toBe(400);
      expect(r.body.error).toBe(r.body.message);
    }
    expect((await sql('SELECT COUNT(*)::int AS n FROM survey.responses')).rows[0].n).toBe(0);
  });

  it('refuse une version de texte de consentement qui n\'est pas celle du questionnaire', async () => {
    const inv = await mk('investigator');
    const r = await post(inv, interview({ consent_text_version: 'consent-v0' }));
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
    const r = await post(inv, b);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('VALIDATION_FAILED');
    const fields = r.body.errors.map((e: any) => `${e.field}|${e.code}`).sort();
    expect(fields).toEqual(['answers.q11|required', 'answers.q3|required', 'respondent.first_name|required']);
    for (const t of ['responses', 'answers', 'respondent_identity']) {
      expect((await sql(`SELECT COUNT(*)::int AS n FROM survey.${t}`)).rows[0].n).toBe(0);
    }
  });

  it('ne force pas les questions facultatives ni le contact', async () => {
    const inv = await mk('investigator');
    const b = interview();
    for (const q of ['q1', 'q2', 'q10', 'q13']) delete b.answers[q];
    b.answers.q14 = { selected: ['oui'] };
    const r = await post(inv, b);
    expect(r.status).toBe(201);
    expect((await sql('SELECT COUNT(*)::int AS n FROM survey.answers WHERE response_id = $1', [r.body.data.id])).rows[0].n).toBe(7);
  });

  it('refuse les réponses Q6 à Q8 quand Q5 = Non, et le contact quand Q14 = Non', async () => {
    const inv = await mk('investigator');
    const b = interview();
    b.answers.q6 = { selected: ['parfois'] };
    const r = await post(inv, { ...b, contact: '+221771234567' });
    expect(r.status).toBe(400);
    expect(r.body.errors.map((e: any) => `${e.field}|${e.code}`).sort()).toEqual(['answers.q6|not_applicable', 'contact|not_applicable']);
  });

  it('exige Q6 à Q8 quand Q5 = Oui', async () => {
    const inv = await mk('investigator');
    const b = interview();
    b.answers.q5 = { selected: ['oui'] };
    const r = await post(inv, b);
    expect(r.body.errors.map((e: any) => e.field).sort()).toEqual(['answers.q6', 'answers.q7', 'answers.q8']);
  });

  it('refuse un questionnaire inconnu, non publié ou une version qui ne correspond pas', async () => {
    const inv = await mk('investigator');
    expect((await post(inv, interview({ questionnaire_id: NIL_UUID }))).status).toBe(400);
    const draft = (await sql(
      `INSERT INTO survey.questionnaires (campaign_id, version, status, definition)
       SELECT campaign_id, 9, 'draft', definition FROM survey.questionnaires LIMIT 1 RETURNING id`
    )).rows[0].id;
    expect((await post(inv, interview({ questionnaire_id: draft }))).status).toBe(400);
    expect((await post(inv, interview({ questionnaire_version: 2 }))).status).toBe(400);
    expect((await post(inv, (() => { const b: any = interview(); delete b.questionnaire_id; return b; })())).status).toBe(400);
    expect((await sql('SELECT COUNT(*)::int AS n FROM survey.responses')).rows[0].n).toBe(0);
  });

  it('seuls les enquêteurs enregistrent un entretien', async () => {
    const sup = await mk('supervisor');
    const admin = await mk('survey_admin');
    expect((await post(sup, interview())).status).toBe(403);
    expect((await post(admin, interview())).status).toBe(403);
  });
});

describe('version du questionnaire conservée', () => {
  it('chaque réponse garde la version utilisée ; une version 2 publiée plus tard n\'est pas servie à la campagne en cours', async () => {
    const inv = await mk('investigator');
    const r1 = await post(inv, interview());
    // Publication d'une version 2 (même contenu, version suivante) : c'est la voie normale d'évolution.
    const v2 = { ...JSON.parse(JSON.stringify(QUESTIONNAIRE_V1)), version: 2 };
    const seeded = await seed(v2);
    expect(seeded.created).toBe(true);
    // La campagne en cours garde le questionnaire qui lui est associé (version 1) : la version 2 ne lui est ni servie ni acceptée.
    const active = await api().get(`${API}/questionnaires/active`).set(sAuth(inv));
    expect(active.body.data.version).toBe(1);
    expect(active.body.data.id).toBe(questionnaireId);
    const refused = await post(inv, interview({ questionnaire_id: seeded.questionnaireId, questionnaire_version: 2 }));
    expect(refused.status).toBe(400);
    const r2 = await post(inv, interview());
    expect(r2.status).toBe(201);
    const rows = (await sql('SELECT id, questionnaire_version, questionnaire_id FROM survey.responses ORDER BY created_at')).rows;
    expect(rows.map((x: any) => x.questionnaire_version)).toEqual([1, 1]);
    for (const row of rows) expect(row.questionnaire_id).toBe(questionnaireId);
    expect(r1.body.data.questionnaire_version).toBe(1);
  });

  it('une version publiée est immuable (base et commande de publication) ; le rôle applicatif ne peut pas non plus l\'écrire', async () => {
    const changed = JSON.parse(JSON.stringify(QUESTIONNAIRE_V1));
    changed.sections[0].questions[0].label = 'Quel âge avez-vous réellement ?';
    await expect(seed(changed)).rejects.toThrow(/immutable/);
    // Même le compte de test (propriétaire de droit) est arrêté par le déclencheur d'immuabilité.
    await expect(sql(`UPDATE survey.questionnaires SET definition = '{}'::jsonb WHERE id = $1`, [questionnaireId])).rejects.toThrow(/immutable/);
    await expect(getSurveyPool().query(`UPDATE survey.questionnaires SET definition = '{}'::jsonb WHERE id = $1`, [questionnaireId])).rejects.toMatchObject({ code: expect.stringMatching(/^(23000|42501|P0001)$/) });
    await expect(getSurveyPool().query(`INSERT INTO survey.questionnaires (campaign_id, version, status, definition) VALUES ($1, 5, 'published', '{}')`, [NIL_UUID])).rejects.toMatchObject({ code: expect.stringMatching(/^(23000|42501|P0001)$/) });
    // Republier le même contenu ne change rien.
    expect((await seed()).created).toBe(false);
  });
});

describe('cloisonnement entre enquêteurs', () => {
  it('un enquêteur ne voit pas les réponses d\'un autre ; superviseur d\'équipe oui, superviseur d\'une autre équipe non (liste)', async () => {
    const sup = await mk('supervisor');
    const a = await mk('investigator', { supervisor_id: sup.id });
    const b = await mk('investigator', { supervisor_id: sup.id });
    const created = await post(a, withColis());
    const id = created.body.data.id;
    const other = await api().get(`${API}/responses/${id}`).set(sAuth(b));
    expect(other.status).toBe(404);
    expect(JSON.stringify(other.body)).not.toMatch(/q7|documents|selected/);
    expect((await api().get(`${API}/responses`).set(sAuth(b))).body.data).toEqual([]);
    const mine = await api().get(`${API}/responses`).set(sAuth(a));
    expect(mine.body.data.map((x: any) => x.id)).toEqual([id]);
    expect((await api().get(`${API}/responses`).set(sAuth(sup))).body.data.map((x: any) => x.id)).toEqual([id]);
    const otherSup = await mk('supervisor');
    expect((await api().get(`${API}/responses`).set(sAuth(otherSup))).body.data).toEqual([]);
  });

  it('les nouvelles tables restent hors de portée du rôle restreint côté application SEN GP', async () => {
    const results = await checkIsolation(appUrl());
    expect(results.filter((r) => !r.ok)).toEqual([]);
    await expect(getSurveyPool().query('SELECT * FROM public.users')).rejects.toMatchObject({ code: '42501' });
  });
});
