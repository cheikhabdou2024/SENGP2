import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import pool from '../../src/config/database';
import { closeSurveyPool, getSurveyPool } from '../../src/survey/db';
import { runSurveyMigrations } from '../../src/survey/migrate';
import { createAccount } from '../../src/survey/accounts.service';
import { QUESTIONNAIRE_V1, seedQuestionnaire } from '../../src/survey/questionnaire/seed';
import { SurveyRole } from '../../src/survey/permissions';
import { api, closeDatabase, resetData, setupDatabase } from './helpers';

/** Création d'une campagne (interface 03) : API de lecture des versions publiées, création atomique en brouillon, invariants. */
const APP_PASSWORD = 'survey-app-test-pw-9f2c';
const PW = 'Survey-Passw0rd!';
const base = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'survey-conformance.json'), 'utf8')).base;
const B = '/api/v1/survey/campaigns';
const PUB = '/api/v1/survey/questionnaires/published';
let surveyUrl = '';
let seededCampaignId = '';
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
beforeEach(async () => {
  await resetData();
  await pool.query('DROP TRIGGER IF EXISTS test_fail_after_insert ON survey.campaigns');
  await pool.query('TRUNCATE survey.accounts, survey.responses, survey.audit_log, survey.questionnaires, survey.campaigns RESTART IDENTITY CASCADE');
  process.env.SURVEY_DATABASE_URL = surveyUrl;
  process.env.SURVEY_JWT_SECRET = 'survey-integration-test-secret-0123456789';
  const s = await seedQuestionnaire(getSurveyPool());
  seededCampaignId = s.campaignId;
  seededQuestionnaireId = s.questionnaireId;
});
afterAll(async () => {
  await pool.query('DROP TRIGGER IF EXISTS test_fail_after_insert ON survey.campaigns').catch(() => undefined);
  await pool.query('DROP FUNCTION IF EXISTS survey.test_fail_after_insert()').catch(() => undefined);
  await closeSurveyPool();
  await closeDatabase();
});

interface Login { id: string; token: string }
async function mk(role: SurveyRole, supervisor_id?: string): Promise<Login> {
  counter += 1;
  const email = `${role}${counter}@create.test`;
  const a = await createAccount({ email, full_name: `Compte ${counter}`, role, password: PW, supervisor_id }, null);
  await pool.query('UPDATE survey.accounts SET must_change_password = FALSE WHERE id = $1', [a.id]);
  const res = await api().post('/api/v1/survey/auth/login').send({ email, password: PW });
  return { id: a.id, token: res.body.data.token };
}
const H = (u: { token: string }) => ({ Authorization: `Bearer ${u.token}` });
const body = (over: Record<string, unknown> = {}) => ({ name: 'Campagne de test', starts_on: '2026-03-01', ends_on: '2026-03-31', questionnaire_id: seededQuestionnaireId, ...over });
const create = (admin: Login, over: Record<string, unknown> = {}) => api().post(B).set(H(admin)).send(body(over));
const list = async (admin: Login) => (await api().get(`${B}?limit=50`).set(H(admin))).body.data;
const campaignCount = async () => (await pool.query(`SELECT COUNT(*)::int AS n FROM survey.campaigns`)).rows[0].n as number;
const snapshot = async () => JSON.stringify((await pool.query(`SELECT * FROM survey.campaigns ORDER BY id`)).rows);
const publish = async (version: number, status = 'published', campaignId = seededCampaignId) =>
  (await pool.query(`INSERT INTO survey.questionnaires (campaign_id, version, status, definition) VALUES ($1, $2, $3, $4) RETURNING id`,
    [campaignId, version, status, JSON.stringify({ title: `Titre v${version}`, key: 'cle', version })])).rows[0].id as string;

// =================================================================================================
describe('API de lecture : versions de questionnaire publiées', () => {
  it('liste uniquement les versions publiées, avec titre et version, sans leur contenu', async () => {
    const admin = await mk('survey_admin');
    const v2 = (await seedQuestionnaire(getSurveyPool(), { ...QUESTIONNAIRE_V1, version: 2 })).questionnaireId;
    await publish(7, 'draft');
    await publish(8, 'retired');
    const r = await api().get(PUB).set(H(admin));
    expect(r.status).toBe(200);
    const items = r.body.data;
    expect(items.map((x: any) => [x.id, x.version]).sort()).toEqual([[seededQuestionnaireId, 1], [v2, 2]].sort());
    for (const x of items) {
      expect(Object.keys(x).sort()).toEqual(['id', 'key', 'origin_campaign', 'published_at', 'title', 'version']);
      expect(x.title).toBe(QUESTIONNAIRE_V1.title);
    }
    expect(JSON.stringify(r.body)).not.toMatch(/consent|sections|respondent|"label"/);
    // Version la plus récente d'abord pour un même titre.
    expect(items.map((x: any) => x.version)).toEqual([2, 1]);
  });

  it('liste vide quand aucune version n’est publiée', async () => {
    const admin = await mk('survey_admin');
    await pool.query(`UPDATE survey.questionnaires SET status = 'retired'`);
    expect((await api().get(PUB).set(H(admin))).body.data).toEqual([]);
  });

  it('réservée à l’administrateur : 401 sans jeton, 403 pour enquêteur et superviseur', async () => {
    const sup = await mk('supervisor');
    const inv = await mk('investigator', sup.id);
    expect((await api().get(PUB)).status).toBe(401);
    expect((await api().get(PUB).set({ Authorization: 'Bearer faux' })).status).toBe(401);
    for (const u of [sup, inv]) expect((await api().get(PUB).set(H(u))).status).toBe(403);
  });
});

// =================================================================================================
describe('création d’une campagne en brouillon', () => {
  it('crée un brouillon avec le questionnaire et la version exacts, l’objectif, et journalise', async () => {
    const admin = await mk('survey_admin');
    const before = await campaignCount();
    const r = await create(admin, { name: '  Collecte Dakar — Été  ', description: ' Périmètre : Dakar ', target_interviews: 2000 });
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({
      name: 'Collecte Dakar — Été', description: 'Périmètre : Dakar', status: 'draft',
      starts_on: '2026-03-01', ends_on: '2026-03-31',
      questionnaire_id: seededQuestionnaireId, questionnaire_version: 1, target_interviews: 2000,
      interviews: 0, investigators: 0, supervisors: 0,
    });
    expect(await campaignCount()).toBe(before + 1);
    const db = (await pool.query(`SELECT status, questionnaire_id, questionnaire_version, target_interviews, created_by FROM survey.campaigns WHERE id = $1`, [r.body.data.id])).rows[0];
    expect(db).toEqual({ status: 'draft', questionnaire_id: seededQuestionnaireId, questionnaire_version: 1, target_interviews: 2000, created_by: admin.id });
    const audit = (await pool.query(`SELECT actor_id, actor_role, target_id, metadata FROM survey.audit_log WHERE action = 'campaign.created'`)).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_id: admin.id, actor_role: 'survey_admin', target_id: r.body.data.id });
    expect(audit[0].metadata).toEqual({ status: 'draft', questionnaire_id: seededQuestionnaireId, questionnaire_version: 1, target_interviews: 2000 });
    // Retrouvable dans la liste.
    expect((await list(admin)).items.map((x: any) => x.id)).toContain(r.body.data.id);
  });

  it('associe la version SÉLECTIONNÉE, jamais la plus récente', async () => {
    const admin = await mk('survey_admin');
    const v2 = (await seedQuestionnaire(getSurveyPool(), { ...QUESTIONNAIRE_V1, version: 2 })).questionnaireId;
    const old = await create(admin, { name: 'Sur la version 1', questionnaire_id: seededQuestionnaireId });
    const recent = await create(admin, { name: 'Sur la version 2', questionnaire_id: v2 });
    expect([old.body.data.questionnaire_version, recent.body.data.questionnaire_version]).toEqual([1, 2]);
    expect(old.body.data.questionnaire_id).toBe(seededQuestionnaireId);
  });

  it('objectif facultatif : absent ou null = NULL, jamais de valeur par défaut', async () => {
    const admin = await mk('survey_admin');
    const a = await create(admin, { name: 'Sans objectif' });
    const b = await create(admin, { name: 'Objectif nul', target_interviews: null });
    expect([a.status, a.body.data.target_interviews, b.status, b.body.data.target_interviews]).toEqual([201, null, 201, null]);
    expect((await pool.query(`SELECT target_interviews FROM survey.campaigns WHERE id = ANY($1)`, [[a.body.data.id, b.body.data.id]])).rows.map((r) => r.target_interviews)).toEqual([null, null]);
    expect((await pool.query(`SELECT metadata FROM survey.audit_log WHERE action = 'campaign.created' ORDER BY id`)).rows[0].metadata.target_interviews).toBeNull();
    const big = await create(admin, { name: 'Objectif maximal', target_interviews: 2147483647 });
    expect([big.status, big.body.data.target_interviews]).toEqual([201, 2147483647]);
    expect((await create(admin, { name: 'Objectif un', target_interviews: 1 })).body.data.target_interviews).toBe(1);
  });

  it('refuse un objectif qui n’est pas un entier positif', async () => {
    const admin = await mk('survey_admin');
    const before = await campaignCount();
    for (const bad of [0, -1, -2000, 1.5, 0.5, '12', '2 000', 'abc', '', true, false, [], {}, 2147483648, 1e12]) {
      const r = await create(admin, { name: `Objectif ${JSON.stringify(bad)}`, target_interviews: bad });
      expect([JSON.stringify(bad), r.status]).toEqual([JSON.stringify(bad), 400]);
    }
    expect(await campaignCount()).toBe(before);
    // La base le garantit aussi.
    await expect(pool.query(`INSERT INTO survey.campaigns (name, target_interviews) VALUES ('SQL zéro', 0)`)).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(`INSERT INTO survey.campaigns (name, target_interviews) VALUES ('SQL négatif', -3)`)).rejects.toMatchObject({ code: '23514' });
  });

  it('refuse les noms équivalents (casse, accents) : 409 NAME_TAKEN ; accepte le nom tel que saisi', async () => {
    const admin = await mk('survey_admin');
    const first = await create(admin, { name: 'Réseau Diaspora Été' });
    expect(first.body.data.name).toBe('Réseau Diaspora Été');
    for (const n of ['reseau diaspora ete', 'RÉSEAU DIASPORA ÉTÉ', 'Reseau Diaspora Été', '  réseau diaspora été  ']) {
      const r = await create(admin, { name: n });
      expect([r.status, r.body.code]).toEqual([409, 'NAME_TAKEN']);
    }
    // Même nom que la campagne publiée par le script (insensible à la casse et aux accents).
    expect((await create(admin, { name: 'ENQUETE VOYAGEURS ET MOBILISATION DES GP' })).body.code).toBe('NAME_TAKEN');
    expect(await campaignCount()).toBe(2);
  });

  it('valide le nom et la description', async () => {
    const admin = await mk('survey_admin');
    const before = await campaignCount();
    for (const bad of [{ name: '' }, { name: '  ' }, { name: 'ab' }, { name: 'x'.repeat(161) }, { name: 42 }, { name: null }, { description: 'd'.repeat(301) }, { name: 'Valide', description: 7 }]) {
      expect((await create(admin, bad)).status).toBe(400);
    }
    expect((await api().post(B).set(H(admin)).send({ starts_on: '2026-03-01', ends_on: '2026-03-31', questionnaire_id: seededQuestionnaireId })).status).toBe(400);
    expect(await campaignCount()).toBe(before);
    expect((await create(admin, { name: 'x'.repeat(160), description: 'd'.repeat(300) })).status).toBe(201);
  });

  it('dates obligatoires et cohérentes : début <= fin ; dates de calendrier exactes, sans décalage de fuseau', async () => {
    const admin = await mk('survey_admin');
    const before = await campaignCount();
    for (const bad of [
      { starts_on: undefined }, { ends_on: undefined }, { starts_on: null }, { ends_on: null }, { starts_on: '' },
      { starts_on: '2026-3-1' }, { starts_on: '01/03/2026' }, { starts_on: '2026-13-01' }, { ends_on: '2026-02-30' }, { ends_on: '2027-02-29' },
      { starts_on: '2026-03-02', ends_on: '2026-03-01' }, { starts_on: 20260301 }, { ends_on: '2026-03-31T00:00:00Z' },
    ]) {
      const r = await create(admin, { name: `Dates ${JSON.stringify(bad)}`, ...bad });
      expect([JSON.stringify(bad), r.status]).toEqual([JSON.stringify(bad), 400]);
    }
    expect(await campaignCount()).toBe(before);
    const inverted = await create(admin, { name: 'Dates inversées', starts_on: '2026-04-02', ends_on: '2026-04-01' });
    expect([inverted.status, inverted.body.code]).toEqual([400, 'INVALID_DATES']);
    // Même jour : accepté. Année bissextile et bornes d'année : restituées telles quelles.
    for (const [s, e] of [['2026-05-05', '2026-05-05'], ['2028-02-29', '2028-02-29'], ['2026-12-31', '2027-01-01'], ['2026-01-01', '2026-12-31']]) {
      const r = await create(admin, { name: `Dates ${s}→${e}`, starts_on: s, ends_on: e });
      expect([r.status, r.body.data.starts_on, r.body.data.ends_on]).toEqual([201, s, e]);
    }
    await expect(pool.query(`INSERT INTO survey.campaigns (name, starts_on, ends_on) VALUES ('SQL inversée', '2026-02-01', '2026-01-01')`)).rejects.toMatchObject({ code: '23514' });
  });

  it('refuse une version de questionnaire absente, inexistante, non publiée ou mal formée ; aucune campagne n’est créée et le nom n’est pas consommé', async () => {
    const admin = await mk('survey_admin');
    const draftQ = await publish(5, 'draft');
    const retiredQ = await publish(6, 'retired');
    const before = await campaignCount();
    for (const bad of [crypto.randomUUID(), draftQ, retiredQ]) {
      const r = await create(admin, { name: 'Nom préservé', questionnaire_id: bad });
      expect([r.status, r.body.code]).toEqual([400, 'INVALID_QUESTIONNAIRE']);
    }
    for (const bad of [undefined, null, '', 'pas-un-uuid', 123, {}]) {
      expect((await create(admin, { name: 'Nom préservé', questionnaire_id: bad })).status).toBe(400);
    }
    expect(await campaignCount()).toBe(before);
    expect((await pool.query(`SELECT COUNT(*)::int AS n FROM survey.audit_log WHERE action = 'campaign.created'`)).rows[0].n).toBe(0);
    // Le même nom reste utilisable avec une version valide.
    expect((await create(admin, { name: 'Nom préservé' })).status).toBe(201);
  });

  it('atomicité : un échec après l’insertion annule tout (aucune campagne, aucune trace d’audit) ; le nom reste libre', async () => {
    const admin = await mk('survey_admin');
    await pool.query(`CREATE OR REPLACE FUNCTION survey.test_fail_after_insert() RETURNS trigger AS $$
      BEGIN IF NEW.name LIKE 'ATOMIC%' THEN RAISE EXCEPTION 'échec simulé après insertion'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`);
    await pool.query(`CREATE TRIGGER test_fail_after_insert AFTER INSERT ON survey.campaigns FOR EACH ROW EXECUTE FUNCTION survey.test_fail_after_insert()`);
    try {
      const before = await campaignCount();
      const r = await create(admin, { name: 'ATOMIC test', target_interviews: 10 });
      expect(r.status).toBe(500);
      expect(await campaignCount()).toBe(before);
      expect((await pool.query(`SELECT COUNT(*)::int AS n FROM survey.audit_log WHERE action = 'campaign.created'`)).rows[0].n).toBe(0);
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS test_fail_after_insert ON survey.campaigns');
      await pool.query('DROP FUNCTION IF EXISTS survey.test_fail_after_insert()');
    }
    const ok = await create(admin, { name: 'ATOMIC test', target_interviews: 10 });
    expect(ok.status).toBe(201);
  });

  it('double soumission : cinq requêtes identiques simultanées créent une seule campagne', async () => {
    const admin = await mk('survey_admin');
    const before = await campaignCount();
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => create(admin, { name: 'Double clic', target_interviews: 500 })));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    const lost = rs.filter((r) => r.status === 409);
    expect(lost).toHaveLength(4);
    for (const r of lost) expect(r.body.code).toBe('NAME_TAKEN');
    expect(await campaignCount()).toBe(before + 1);
    expect((await pool.query(`SELECT COUNT(*)::int AS n FROM survey.audit_log WHERE action = 'campaign.created'`)).rows[0].n).toBe(1);
  });

  it('accès : 401 sans jeton, 403 pour enquêteur et superviseur ; aucune campagne créée', async () => {
    const sup = await mk('supervisor');
    const inv = await mk('investigator', sup.id);
    const before = await campaignCount();
    expect((await api().post(B).send(body())).status).toBe(401);
    expect((await api().post(B).set({ Authorization: 'Bearer faux' }).send(body())).status).toBe(401);
    for (const u of [sup, inv]) expect((await api().post(B).set(H(u)).send(body())).status).toBe(403);
    expect(await campaignCount()).toBe(before);
  });
});

// =================================================================================================
describe('invariants métier à la création', () => {
  it('reste en brouillon : aucune activation, même sans campagne en cours et même avec un statut fourni', async () => {
    const admin = await mk('survey_admin');
    await pool.query(`UPDATE survey.campaigns SET status = 'closed' WHERE id = $1`, [seededCampaignId]); // plus aucune campagne en cours
    const r = await create(admin, { name: 'Pas d’activation', status: 'active', questionnaire_version: 99 });
    expect(r.status).toBe(201);
    expect(r.body.data.status).toBe('draft');
    expect(r.body.data.questionnaire_version).toBe(1); // la version vient de la base, pas du client
    expect((await pool.query(`SELECT COUNT(*)::int AS n FROM survey.campaigns WHERE status = 'active'`)).rows[0].n).toBe(0);
    expect((await pool.query(`SELECT COUNT(*)::int AS n FROM survey.audit_log WHERE action = 'campaign.status_changed'`)).rows[0].n).toBe(0);
  });

  it('n’altère aucune autre campagne ni le questionnaire servi aux enquêteurs', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const inv = await mk('investigator', sup.id);
    const before = await snapshot();
    const servedBefore = (await api().get('/api/v1/survey/questionnaires/active').set(H(inv))).body.data;
    const r = await create(admin, { name: 'Nouvelle sans effet', target_interviews: 100 });
    expect(r.status).toBe(201);
    const after = JSON.parse(await snapshot()).filter((c: any) => c.id !== r.body.data.id);
    expect(JSON.stringify(after)).toBe(before);
    const servedAfter = (await api().get('/api/v1/survey/questionnaires/active').set(H(inv))).body.data;
    expect([servedAfter.id, servedAfter.version, servedAfter.campaign_id]).toEqual([servedBefore.id, servedBefore.version, seededCampaignId]);
    // Aucune affectation d'équipe créée.
    expect((await pool.query(`SELECT COUNT(*)::int AS n FROM survey.accounts WHERE supervisor_id IS NOT NULL`)).rows[0].n).toBe(1);
    expect(r.body.data).toMatchObject({ investigators: 0, supervisors: 0, interviews: 0 });
  });

  it('la règle « une seule campagne en cours » reste inchangée : un brouillon créé ne peut pas démarrer tant qu’une autre est en cours', async () => {
    const admin = await mk('survey_admin');
    const c = (await create(admin, { name: 'À démarrer plus tard' })).body.data;
    const r = await api().post(`${B}/${c.id}/status`).set(H(admin)).send({ status: 'active' });
    expect([r.status, r.body.code]).toEqual([409, 'ACTIVE_CAMPAIGN_EXISTS']);
    await api().post(`${B}/${seededCampaignId}/status`).set(H(admin)).send({ status: 'closed' });
    const ok = await api().post(`${B}/${c.id}/status`).set(H(admin)).send({ status: 'active' });
    expect([ok.status, ok.body.data.status]).toEqual([200, 'active']);
  });

  it('le questionnaire et la version restent verrouillés une fois la campagne commencée', async () => {
    const admin = await mk('survey_admin');
    await api().post(`${B}/${seededCampaignId}/status`).set(H(admin)).send({ status: 'closed' });
    const v2 = (await seedQuestionnaire(getSurveyPool(), { ...QUESTIONNAIRE_V1, version: 2 })).questionnaireId;
    const c = (await create(admin, { name: 'À verrouiller' })).body.data;
    await api().post(`${B}/${c.id}/status`).set(H(admin)).send({ status: 'active' });
    const r = await api().patch(`${B}/${c.id}`).set(H(admin)).send({ questionnaire_id: v2 });
    expect([r.status, r.body.code]).toEqual([409, 'QUESTIONNAIRE_LOCKED']);
    await expect(pool.query(`UPDATE survey.campaigns SET questionnaire_id = $2, questionnaire_version = 2 WHERE id = $1`, [c.id, v2])).rejects.toMatchObject({ code: '23000' });
    expect((await list(admin)).items.find((x: any) => x.id === c.id)).toMatchObject({ questionnaire_id: seededQuestionnaireId, questionnaire_version: 1 });
  });

  it('une version déjà utilisée par la campagne en cours peut servir à une nouvelle campagne, sans rien changer à la première', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    const interviewBody = () => ({
      questionnaire_id: seededQuestionnaireId, consent_given: true, consent_text_version: 'consent-v1', language: 'fr',
      client_uuid: crypto.randomUUID(), respondent: { first_name: 'Test', last_name: 'Partage' }, answers: JSON.parse(JSON.stringify(base.answers)),
    });
    const first = await api().post('/api/v1/survey/responses').set(H(inv)).send(interviewBody());
    expect(first.status).toBe(201);
    expect(first.body.data.campaign_id).toBe(seededCampaignId);
    const c = (await create(admin, { name: 'Même version, nouvelle campagne' })).body.data; // version 1, déjà portée par la campagne en cours
    expect(c.questionnaire_id).toBe(seededQuestionnaireId);
    await api().post(`${B}/${seededCampaignId}/status`).set(H(admin)).send({ status: 'closed' });
    expect((await api().post(`${B}/${c.id}/status`).set(H(admin)).send({ status: 'active' })).status).toBe(200);
    // Les nouveaux entretiens vont à la nouvelle campagne en cours ; les anciens gardent la leur.
    const served = (await api().get('/api/v1/survey/questionnaires/active').set(H(inv))).body.data;
    expect([served.id, served.version, served.campaign_id, served.campaign_name]).toEqual([seededQuestionnaireId, 1, c.id, 'Même version, nouvelle campagne']);
    const second = await api().post('/api/v1/survey/responses').set(H(inv)).send(interviewBody());
    expect(second.status).toBe(201);
    expect(second.body.data.campaign_id).toBe(c.id);
    const rows = (await pool.query(`SELECT campaign_id, questionnaire_id, questionnaire_version FROM survey.responses ORDER BY created_at`)).rows;
    expect(rows).toEqual([
      { campaign_id: seededCampaignId, questionnaire_id: seededQuestionnaireId, questionnaire_version: 1 },
      { campaign_id: c.id, questionnaire_id: seededQuestionnaireId, questionnaire_version: 1 },
    ]);
    // Une campagne terminée n'accepte plus d'entretien, même avec la version qu'elle a portée.
    await api().post(`${B}/${c.id}/status`).set(H(admin)).send({ status: 'closed' });
    expect((await api().post('/api/v1/survey/responses').set(H(inv)).send(interviewBody())).status).toBe(400);
  });
});

// =================================================================================================
describe('migration 005', () => {
  it('ajoute target_interviews (NULL par défaut) sans toucher aux données existantes ni au schéma public', async () => {
    const admin = await mk('survey_admin');
    const before = (await pool.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`)).rows[0].n;
    const row = (await list(admin)).items.find((x: any) => x.id === seededCampaignId);
    expect(row.target_interviews).toBeNull();
    const col = (await pool.query(`SELECT is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'survey' AND table_name = 'campaigns' AND column_name = 'target_interviews'`)).rows[0];
    expect(col).toEqual({ is_nullable: 'YES', column_default: null });
    expect((await pool.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`)).rows[0].n).toBe(before);
    const again = await runSurveyMigrations({ adminUrl: process.env.TEST_DATABASE_URL as string, appPassword: APP_PASSWORD });
    expect(again.applied).toEqual([]);
  });

  it('la base garantit l’exactitude (identifiant + version) sans exiger que la campagne soit l’origine de la version', async () => {
    const other = (await pool.query(`INSERT INTO survey.campaigns (name) VALUES ('Autre origine') RETURNING id`)).rows[0].id;
    // Version d'une autre campagne : acceptée.
    await pool.query(`INSERT INTO survey.campaigns (name, questionnaire_id, questionnaire_version) VALUES ('Réutilise', $1, 1)`, [seededQuestionnaireId]);
    // Mauvaise version pour cet identifiant, ou identifiant inconnu : refusés.
    await expect(pool.query(`INSERT INTO survey.campaigns (name, questionnaire_id, questionnaire_version) VALUES ('Mauvaise version', $1, 2)`, [seededQuestionnaireId])).rejects.toMatchObject({ code: '23503' });
    await expect(pool.query(`INSERT INTO survey.campaigns (name, questionnaire_id, questionnaire_version) VALUES ('Inconnue', $1, 1)`, [crypto.randomUUID()])).rejects.toMatchObject({ code: '23503' });
    await expect(pool.query(`INSERT INTO survey.campaigns (name, questionnaire_id) VALUES ('Sans version', $1)`, [seededQuestionnaireId])).rejects.toMatchObject({ code: '23514' });
    expect(other).toBeTruthy();
  });
});
