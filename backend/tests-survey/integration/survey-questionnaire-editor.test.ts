import { Pool } from 'pg';
import { api, appUrl, closeAll, resetData, resetSurveyDatabase, seed } from './harness';
import { API, base, interviewBody, mk, restoreAppEnv, sAuth, sql } from './helpers';

let v1Id = '';

const today = () => new Date().toISOString().slice(0, 10);
const inDays = (n: number) => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10);

beforeAll(resetSurveyDatabase);
beforeEach(async () => {
  await resetData();
  restoreAppEnv();
  await sql('TRUNCATE survey.campaigns CASCADE');
  await sql('DELETE FROM survey.questionnaires');
  v1Id = (await seed()).questionnaireId;
});
afterAll(closeAll);

const create = (u: { token: string }, body: object) => api().post(`${API}/questionnaires`).set(sAuth(u)).send(body);
const get = (u: { token: string }, id: string) => api().get(`${API}/questionnaires/${id}`).set(sAuth(u));
const save = (u: { token: string }, id: string, definition: unknown) => api().put(`${API}/questionnaires/${id}`).set(sAuth(u)).send({ definition });
const publish = (u: { token: string }, id: string, consent_validated: boolean | null = true) => api().post(`${API}/questionnaires/${id}/publish`).set(sAuth(u)).send(consent_validated === null ? {} : { consent_validated });

describe('création et enregistrement d\'un brouillon', () => {
  it('modèle de départ : brouillon valide, famille dérivée du titre, version 1, journalisé', async () => {
    const admin = await mk('survey_admin');
    const r = await create(admin, { title: 'Enquête Marchés de Dakar' });
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ status: 'draft', family_key: 'enquete-marches-de-dakar', version: 1, issues: [] });
    expect(r.body.data.definition).toMatchObject({ key: 'enquete-marches-de-dakar', version: 1, language: 'fr', title: 'Enquête Marchés de Dakar' });
    expect((await sql(`SELECT 1 FROM survey.audit_log WHERE action = 'questionnaire.created'`)).rowCount).toBe(1);
    // Un second titre identique reçoit un autre nom de famille (jamais de collision).
    expect((await create(admin, { title: 'Enquête Marchés de Dakar' })).body.data.family_key).toBe('enquete-marches-de-dakar-2');
  });

  it('droits : administrateur seulement ; anonyme refusé ; paramètres invalides refusés', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const inv = await mk('investigator');
    for (const u of [sup, inv]) {
      expect((await create(u, { title: 'Pirate' })).status).toBe(403);
      expect((await api().get(`${API}/questionnaires`).set(sAuth(u))).status).toBe(403);
    }
    expect((await api().post(`${API}/questionnaires`).send({ title: 'Anonyme' })).status).toBe(401);
    expect((await create(admin, { title: 'ab' })).status).toBe(400);
    expect((await create(admin, { title: 'Titre valide', language: 'zz' })).status).toBe(400);
    expect((await get(admin, 'pas-un-uuid')).status).toBe(400);
    expect((await get(admin, '00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });

  it('enregistrer un brouillon incomplet est permis et renvoie les problèmes ; la famille et la version ne sont pas modifiables', async () => {
    const admin = await mk('survey_admin');
    const c = (await create(admin, { title: 'Enquête incomplète' })).body.data;
    const def = JSON.parse(JSON.stringify(c.definition));
    def.key = 'pirate'; def.version = 42; def.sections[0].questions[0].options = [def.sections[0].questions[0].options[0]];
    const r = await save(admin, c.id, def);
    expect(r.status).toBe(200);
    expect(r.body.data.issues.map((i: { code: string }) => i.code)).toContain('options_min_two');
    const after = (await get(admin, c.id)).body.data;
    expect(after.definition.key).toBe(c.family_key);
    expect(after.definition.version).toBe(1);
    expect(after.definition.extra).toBeUndefined();
  });

  it('la publication d\'un brouillon invalide est refusée avec la liste des problèmes', async () => {
    const admin = await mk('survey_admin');
    const c = (await create(admin, { title: 'Enquête à corriger' })).body.data;
    const def = JSON.parse(JSON.stringify(c.definition));
    def.sections[0].questions[0].label = '';
    await save(admin, c.id, def);
    const r = await publish(admin, c.id);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('INVALID_DEFINITION');
    expect(r.body.errors.map((e: { code: string }) => e.code)).toContain('question_label_required');
    expect((await get(admin, c.id)).body.data.status).toBe('draft');
  });
});

describe('publication, immutabilité, retrait', () => {
  it('publier exige la confirmation juridique, l\'enregistre (qui, quand) et rend la version immuable', async () => {
    const admin = await mk('survey_admin');
    const c = (await create(admin, { title: 'Enquête à publier' })).body.data;
    expect((await publish(admin, c.id, false)).status).toBe(400);
    expect((await publish(admin, c.id, null)).status).toBe(400);
    expect((await publish(admin, c.id)).status).toBe(200);
    const row = (await sql(`SELECT status, consent_validated_by, consent_validated_at FROM survey.questionnaires WHERE id = $1`, [c.id])).rows[0];
    expect(row.status).toBe('published');
    expect(row.consent_validated_by).toBe(admin.id);
    expect(row.consent_validated_at).not.toBeNull();
    const audit = (await sql(`SELECT metadata FROM survey.audit_log WHERE action = 'questionnaire.published'`)).rows[0].metadata;
    expect(audit).toMatchObject({ family: c.family_key, version: 1, consent_validated: true });
    // Plus aucune modification ni nouvelle publication.
    expect((await save(admin, c.id, c.definition)).status).toBe(409);
    expect((await publish(admin, c.id)).status).toBe(409);
    expect((await get(admin, c.id)).body.data.issues).toEqual([]);
  });

  it('la base elle-même refuse au rôle applicatif : créer un publié, publier sans confirmation, modifier un publié, ressusciter un retiré', async () => {
    const admin = await mk('survey_admin');
    const c = (await create(admin, { title: 'Enquête gardée' })).body.data;
    const pool = new Pool({ connectionString: appUrl(), max: 1 });
    try {
      const fail = (text: string, params: unknown[] = []) => expect(pool.query(text, params)).rejects.toMatchObject({ code: expect.stringMatching(/^(23000|42501|P0001)$/) });
      await fail(`INSERT INTO survey.questionnaires (family_key, version, status, definition) VALUES ('x-y-z', 1, 'published', '{}')`);
      await fail(`UPDATE survey.questionnaires SET status = 'published' WHERE id = $1`, [c.id]); // sans confirmation enregistrée
      await fail(`UPDATE survey.questionnaires SET status = 'published', consent_validated_at = NOW() WHERE id = $1`, [c.id]); // sans auteur
      await publish(admin, c.id);
      await fail(`UPDATE survey.questionnaires SET definition = '{}' WHERE id = $1`, [c.id]);
      await fail(`UPDATE survey.questionnaires SET status = 'draft' WHERE id = $1`, [c.id]);
      await fail(`UPDATE survey.questionnaires SET family_key = 'autre-nom' WHERE id = $1`, [c.id]);
      await fail(`UPDATE survey.questionnaires SET consent_validated_by = NULL WHERE id = $1`, [c.id]);
      await fail(`DELETE FROM survey.questionnaires WHERE id = $1`, [c.id]);
      expect((await api().post(`${API}/questionnaires/${c.id}/retire`).set(sAuth(admin))).status).toBe(200);
      await fail(`UPDATE survey.questionnaires SET status = 'published' WHERE id = $1`, [c.id]);
      await fail(`UPDATE survey.questionnaires SET status = 'draft' WHERE id = $1`, [c.id]);
    } finally { await pool.end(); }
  });

  it('retrait : seulement un publié ; un retiré n\'est plus proposé aux nouvelles campagnes', async () => {
    const admin = await mk('survey_admin');
    const c = (await create(admin, { title: 'Enquête retirée' })).body.data;
    expect((await api().post(`${API}/questionnaires/${c.id}/retire`).set(sAuth(admin))).status).toBe(409); // brouillon
    await publish(admin, c.id);
    expect((await api().get(`${API}/questionnaires/published`).set(sAuth(admin))).body.data.map((q: { id: string }) => q.id)).toContain(c.id);
    expect((await api().post(`${API}/questionnaires/${c.id}/retire`).set(sAuth(admin))).status).toBe(200);
    expect((await api().get(`${API}/questionnaires/published`).set(sAuth(admin))).body.data.map((q: { id: string }) => q.id)).not.toContain(c.id);
    expect((await api().post(`${API}/questionnaires/${c.id}/retire`).set(sAuth(admin))).status).toBe(409);
  });
});

describe('nouvelles versions et consentement', () => {
  it('la version 1 existante reçoit sa famille ; une nouvelle version = copie en brouillon, numéro suivant, un seul brouillon par enquête', async () => {
    const admin = await mk('survey_admin');
    const list = (await api().get(`${API}/questionnaires`).set(sAuth(admin))).body.data;
    const v1 = list.find((q: { id: string }) => q.id === v1Id);
    expect(v1).toMatchObject({ status: 'published', version: 1 });
    expect(v1.family_key).toEqual(expect.any(String));
    const d = await create(admin, { title: 'Version 2', copy_from: v1Id, as: 'new_version' });
    expect(d.status).toBe(201);
    expect(d.body.data).toMatchObject({ status: 'draft', version: 2, family_key: v1.family_key });
    expect(d.body.data.issues).toEqual([]); // la copie de la V1 réelle est valide (langue ajoutée)
    expect((await create(admin, { title: 'Version 3', copy_from: v1Id, as: 'new_version' })).body.code).toBe('DRAFT_EXISTS');
    // Copie vers une AUTRE enquête : nouvelle famille, version 1.
    const other = (await create(admin, { title: 'Autre enquête', copy_from: v1Id, as: 'new_family' })).body.data;
    expect(other).toMatchObject({ version: 1 });
    expect(other.family_key).not.toBe(v1.family_key);
  });

  it('version de consentement : réutiliser un identifiant avec un AUTRE texte bloque la publication ; le même texte est accepté', async () => {
    const admin = await mk('survey_admin');
    const v2 = (await create(admin, { title: 'Version 2', copy_from: v1Id, as: 'new_version' })).body.data;
    const def = JSON.parse(JSON.stringify(v2.definition));
    def.consent.text = [...def.consent.text, 'Paragraphe ajouté.'];
    const r = await save(admin, v2.id, def);
    expect(r.body.data.issues.map((i: { code: string }) => i.code)).toContain('consent_version_reused_with_other_text');
    const blocked = await publish(admin, v2.id);
    expect(blocked.status).toBe(409);
    expect(blocked.body.errors.map((e: { code: string }) => e.code)).toContain('consent_version_reused_with_other_text');
    def.consent.version = 'consent-v2';
    expect((await save(admin, v2.id, def)).body.data.issues).toEqual([]);
    expect((await publish(admin, v2.id)).status).toBe(200);
    // Texte inchangé et identifiant inchangé : accepté.
    const v3 = (await create(admin, { title: 'Version 3', copy_from: v2.id, as: 'new_version' })).body.data;
    expect(v3.version).toBe(3);
    expect(v3.issues).toEqual([]);
  });
});

describe('de bout en bout : une enquête créée dans l\'éditeur est collectée sans toucher au code', () => {
  it('deux campagnes parallèles avec des questionnaires différents, sans interférence ; langue de l\'entretien enregistrée', async () => {
    const admin = await mk('survey_admin');
    const invOld = await mk('investigator', { assign: false });
    const invNew = await mk('investigator', { assign: false });
    // Nouvelle enquête (wolof) : deux questions, une conditionnelle.
    const c = (await create(admin, { title: 'Enquête Marchés', language: 'wo' })).body.data;
    const def = JSON.parse(JSON.stringify(c.definition));
    def.sections[0].questions = [
      { id: 'q1', number: 1, type: 'single', required: true, sensitive: false, label: 'Vendez-vous sur un marché ?', options: [{ value: 'oui', label: 'Oui' }, { value: 'non', label: 'Non' }] },
      { id: 'q2', number: 2, type: 'multiple', required: true, sensitive: false, label: 'Quels produits ?', visible_if: { question: 'q1', equals: 'oui' }, options: [{ value: 'fruits', label: 'Fruits' }, { value: 'poisson', label: 'Poisson' }, { value: 'autre', label: 'Autre', text: { label: 'Précisez', required: false, max: 80 } }] },
    ];
    expect((await save(admin, c.id, def)).body.data.issues).toEqual([]);
    expect((await publish(admin, c.id)).status).toBe(200);

    const mkCampaign = async (name: string, qid: string) => {
      const r = await api().post(`${API}/campaigns`).set(sAuth(admin)).send({ name, starts_on: today(), ends_on: inDays(30), questionnaire_id: qid, target_interviews: 10 });
      expect(r.status).toBe(201);
      return r.body.data.id as string;
    };
    const oldCampaign = await mkCampaign('Campagne V1', v1Id);
    const newCampaign = await mkCampaign('Campagne Marchés', c.id);
    for (const [camp, inv] of [[oldCampaign, invOld], [newCampaign, invNew]] as const) {
      expect((await api().post(`${API}/campaigns/${camp}/assignments`).set(sAuth(admin)).send({ investigator_id: inv.id })).status).toBe(201);
      expect((await api().post(`${API}/campaigns/${camp}/activate`).set(sAuth(admin)).send({ consent_validated: true })).status).toBe(200);
    }
    // Chaque enquêteur reçoit SON questionnaire.
    const qNew = await api().get(`${API}/questionnaires/active`).set(sAuth(invNew));
    expect(qNew.status).toBe(200);
    expect(qNew.body.data.definition.title).toBe('Enquête Marchés');
    expect(qNew.body.data.definition.language).toBe('wo');
    const qOld = await api().get(`${API}/questionnaires/active`).set(sAuth(invOld));
    expect(qOld.body.data.id).toBe(v1Id);
    // Entretien sur la nouvelle enquête : validé contre SON schéma (la question conditionnelle est exigée si « oui »).
    const body = (answers: object) => interviewBody(qNew.body.data.id, { language: 'wo', questionnaire_version: 1, campaign_id: newCampaign, started_at: new Date(Date.now() - 200000).toISOString(), answers, consent_text_version: qNew.body.data.definition.consent.version });
    expect((await api().post(`${API}/responses`).set(sAuth(invNew)).send(body({ q1: { selected: ['oui'] } }))).status).toBe(400); // q2 manquante
    const ok = await api().post(`${API}/responses`).set(sAuth(invNew)).send(body({ q1: { selected: ['oui'] }, q2: { selected: ['fruits', 'poisson'] } }));
    expect(ok.status).toBe(201);
    expect((await sql(`SELECT language, questionnaire_id, campaign_id FROM survey.responses WHERE id = $1`, [ok.body.data.id])).rows[0]).toEqual({ language: 'wo', questionnaire_id: c.id, campaign_id: newCampaign });
    // Un enquêteur de l'ancienne campagne ne peut pas répondre au nouveau questionnaire (et inversement).
    expect((await api().post(`${API}/responses`).set(sAuth(invOld)).send(interviewBody(c.id, { campaign_id: newCampaign }))).status).toBeGreaterThanOrEqual(400);
    expect((await api().post(`${API}/responses`).set(sAuth(invNew)).send(interviewBody(v1Id, { answers: base.answers }))).status).toBeGreaterThanOrEqual(400);
    // La version publiée utilisée par une campagne reste inchangeable, même par SQL direct du rôle applicatif.
    const pool = new Pool({ connectionString: appUrl(), max: 1 });
    try { await expect(pool.query(`UPDATE survey.questionnaires SET definition = '{}' WHERE id = $1`, [c.id])).rejects.toBeTruthy(); } finally { await pool.end(); }
    expect((await get(admin, c.id)).body.data.campaigns).toBe(1);
  });
});
