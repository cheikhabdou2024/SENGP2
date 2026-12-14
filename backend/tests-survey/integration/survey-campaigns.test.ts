import crypto from 'crypto';
import { getSurveyPool } from '../../src/survey/db';
import { runSurveyMigrations } from '../../src/survey/migrate';
import { api, closeAll, migratorUrl, resetData, resetSurveyDatabase, seed } from './harness';
import { API, interviewBody, Login, mk, sAuth as H, sql } from './helpers';

/**
 * Gestion des campagnes : liste, indicateurs, recherche, filtres, rôles, création, routes supprimées, règles de base, audit.
 * Activation, clôture, suppression et modification générale n'ont plus de route (404) : les règles de la base se vérifient en SQL direct.
 */
const B = `${API}/campaigns`;
let seededCampaignId = '';
let seededQuestionnaireId = '';

beforeAll(resetSurveyDatabase);
beforeEach(async () => {
  await resetData();
  const s = await seed();
  seededCampaignId = s.campaignId;
  seededQuestionnaireId = s.questionnaireId;
});
afterAll(closeAll);

/** Corps de création valide (dates et version du questionnaire sont obligatoires), surchargeable. */
const validBody = (over: Record<string, unknown> = {}) => ({ starts_on: '2026-01-10', ends_on: '2026-02-10', questionnaire_id: seededQuestionnaireId, ...over });
async function newCampaign(admin: Login, body: Record<string, unknown>) {
  const r = await api().post(B).set(H(admin)).send(validBody(body));
  expect(r.status).toBe(201);
  return r.body.data;
}
/** Insère un entretien directement (compte de test) : statut et campagne au choix. */
async function insertResponse(campaignId: string | null, investigatorId: string, status = 'submitted', extra: { version?: number | null; deleted?: boolean } = {}) {
  await sql(
    `INSERT INTO survey.responses (client_uuid, campaign_id, questionnaire_version, investigator_id, status, consent_given, consent_text_version, submitted_at, deleted_at)
     VALUES ($1, $2, $3, $4, $5, TRUE, 'consent-v1', NOW(), $6)`,
    [crypto.randomUUID(), campaignId, extra.version === undefined ? 1 : extra.version, investigatorId, status, extra.deleted ? new Date() : null]
  );
}
/** Publie un questionnaire (SQL direct) et renvoie son identifiant. */
async function publish(campaignId: string, version = 1, status = 'published'): Promise<string> {
  return (await sql(`INSERT INTO survey.questionnaires (campaign_id, version, status, definition) VALUES ($1, $2, $3, '{}') RETURNING id`, [campaignId, version, status])).rows[0].id;
}
const setStatus = (id: string, status: string) => sql(`UPDATE survey.campaigns SET status = $2 WHERE id = $1`, [id, status]);
const closeSeeded = () => setStatus(seededCampaignId, 'closed');
const list = (admin: Login, qs = '') => api().get(`${B}${qs ? `?${qs}` : ''}`).set(H(admin));

describe('rôles et accès direct aux points d’accès', () => {
  it('sans jeton valide : 401 sur la lecture et la création ; les routes supprimées répondent 404 avec ou sans jeton', async () => {
    for (const [m, p] of [['get', B], ['post', B]] as const) {
      expect((await (api() as any)[m](p)).status).toBe(401);
      expect((await (api() as any)[m](p).set({ Authorization: 'Bearer faux' })).status).toBe(401);
    }
    for (const [m, p] of [['patch', `${B}/${crypto.randomUUID()}`], ['post', `${B}/${crypto.randomUUID()}/status`], ['delete', `${B}/${crypto.randomUUID()}`]] as const) {
      expect((await (api() as any)[m](p)).status).toBe(404);
      expect((await (api() as any)[m](p).set({ Authorization: 'Bearer faux' })).status).toBe(404);
    }
  });

  it('enquêteur et superviseur : 403 sur lecture et création ; les routes supprimées sont 404 ; rien n’est modifié', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const inv = await mk('investigator', { supervisor_id: sup.id });
    const c = await newCampaign(admin, { name: 'Campagne protégée' });
    for (const u of [sup, inv]) {
      expect((await api().get(B).set(H(u))).status).toBe(403);
      expect((await api().post(B).set(H(u)).send(validBody({ name: 'Intrus' }))).status).toBe(403);
      expect((await api().patch(`${B}/${c.id}`).set(H(u)).send({ name: 'Piraté' })).status).toBe(404);
      expect((await api().post(`${B}/${c.id}/status`).set(H(u)).send({ status: 'active' })).status).toBe(404);
      expect((await api().delete(`${B}/${c.id}`).set(H(u))).status).toBe(404);
    }
    const after = (await list(admin)).body.data;
    expect(after.items.map((x: any) => x.name).sort()).toEqual(['Campagne protégée', 'Enquête voyageurs et mobilisation des GP'].sort());
    expect(after.items.find((x: any) => x.id === c.id).status).toBe('draft');
  });

  it('un jeton falsifié n’ouvre rien', async () => {
    const admin = await mk('survey_admin');
    expect((await api().get(B).set(H(admin))).status).toBe(200);
    expect((await api().get(B).set({ Authorization: `Bearer ${admin.token}x` })).status).toBe(401);
  });
});

describe('liste et indicateurs', () => {
  it('liste vide hors campagne de départ : zéros cohérents', async () => {
    const admin = await mk('survey_admin');
    await sql('TRUNCATE survey.questionnaires, survey.campaigns RESTART IDENTITY CASCADE');
    const r = await list(admin);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ items: [], total: 0, summary: { total: 0, active: 0, draft: 0, closed: 0 } });
  });

  it('campagne sans équipe et sans entretien : effectifs à 0, jamais de valeur inventée', async () => {
    const admin = await mk('survey_admin');
    const c = await newCampaign(admin, { name: 'Vide' });
    const row = (await list(admin)).body.data.items.find((x: any) => x.id === c.id);
    expect(row).toMatchObject({ name: 'Vide', status: 'draft', interviews: 0, investigators: 0, supervisors: 0, description: null, target_interviews: null });
    expect(Object.keys(row).sort()).toEqual(['created_at', 'description', 'ends_on', 'id', 'interviews', 'investigators', 'name', 'questionnaire_id', 'questionnaire_version', 'starts_on', 'status', 'supervisors', 'target_interviews']);
  });

  it('entretiens, enquêteurs et superviseurs OBSERVÉS : seuls les entretiens soumis comptent', async () => {
    const admin = await mk('survey_admin');
    const supA = await mk('supervisor');
    const supB = await mk('supervisor');
    const i1 = await mk('investigator', { supervisor_id: supA.id });
    const i2 = await mk('investigator', { supervisor_id: supA.id });
    const i3 = await mk('investigator', { supervisor_id: supB.id });
    const idle = await mk('investigator', { supervisor_id: supB.id }); // affecté en équipe mais n'a rien collecté
    const alone = await mk('investigator'); // sans superviseur
    const c = seededCampaignId;
    await insertResponse(c, i1.id, 'submitted');
    await insertResponse(c, i1.id, 'valid');
    await insertResponse(c, i2.id, 'flagged');
    await insertResponse(c, i3.id, 'submitted');
    await insertResponse(c, alone.id, 'submitted');
    // Exclus : brouillon, rejeté, sans questionnaire, supprimé.
    await insertResponse(c, idle.id, 'draft');
    await insertResponse(c, idle.id, 'rejected');
    await insertResponse(c, idle.id, 'submitted', { version: null });
    await insertResponse(c, idle.id, 'submitted', { deleted: true });
    const row = (await list(admin)).body.data.items.find((x: any) => x.id === c);
    expect(row.interviews).toBe(5);
    expect(row.investigators).toBe(4); // i1, i2, i3, alone : pas idle
    expect(row.supervisors).toBe(2); // supA et supB ; « alone » n'a pas de superviseur
  });

  it('un entretien d’une autre campagne ne compte pas', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    const other = await newCampaign(admin, { name: 'Autre' });
    await insertResponse(other.id, inv.id);
    const items = (await list(admin)).body.data.items;
    expect(items.find((x: any) => x.id === other.id).interviews).toBe(1);
    expect(items.find((x: any) => x.id === seededCampaignId).interviews).toBe(0);
  });

  it('les quatre cartes comptent toutes les campagnes et restent cohérentes avec le tableau', async () => {
    const admin = await mk('survey_admin');
    const a = await newCampaign(admin, { name: 'A brouillon' });
    const b = await newCampaign(admin, { name: 'B à terminer' });
    await setStatus(b.id, 'closed');
    const all = (await list(admin, 'limit=50')).body.data;
    expect(all.summary).toEqual({ total: 3, active: 1, draft: 1, closed: 1 });
    expect(all.total).toBe(3);
    expect(all.items.filter((x: any) => x.status === 'active')).toHaveLength(all.summary.active);
    expect(all.items.filter((x: any) => x.status === 'draft')).toHaveLength(all.summary.draft);
    expect(all.items.filter((x: any) => x.status === 'closed')).toHaveLength(all.summary.closed);
    expect(all.summary.active + all.summary.draft + all.summary.closed).toBe(all.summary.total);
    // Un filtre ou une recherche ne change PAS les cartes, seulement le tableau.
    const filtered = (await list(admin, 'status=draft')).body.data;
    expect(filtered.total).toBe(1);
    expect(filtered.items.map((x: any) => x.id)).toEqual([a.id]);
    expect(filtered.summary).toEqual(all.summary);
    expect((await list(admin, 'q=zzz')).body.data.summary).toEqual(all.summary);
  });
});

describe('recherche, filtres, tri et pagination', () => {
  async function fixtures(admin: Login) {
    await sql('TRUNCATE survey.questionnaires, survey.campaigns RESTART IDENTITY CASCADE');
    const mkc = async (name: string, status: string, st: string | null, e: string | null) =>
      (await sql(`INSERT INTO survey.campaigns (name, status, starts_on, ends_on) VALUES ($1, $2, $3, $4) RETURNING id`, [name, status, st, e])).rows[0].id as string;
    // Une seule campagne peut être « en cours » : brouillon, questionnaire associé, puis démarrage.
    const active = await mkc('Voyageurs & mobilisation', 'draft', '2025-01-01', '2025-01-31');
    const q = await publish(active);
    await sql(`UPDATE survey.campaigns SET questionnaire_id = $2, questionnaire_version = 1 WHERE id = $1`, [active, q]);
    await setStatus(active, 'active');
    await mkc('Collecte Dakar', 'draft', '2025-02-10', '2025-02-28');
    await mkc('Pilote diaspora 100%', 'closed', '2024-12-01', '2024-12-20');
    await mkc('Sans dates', 'draft', null, null);
    await mkc('Ouverte depuis mars', 'draft', '2025-03-01', null);
    await mkc('Fin seule', 'closed', null, '2025-01-15');
    return admin;
  }

  it('recherche par nom : insensible à la casse, littérale (« % » et « _ » ne sont pas des jokers)', async () => {
    const admin = await fixtures(await mk('survey_admin'));
    const names = async (qs: string) => (await list(admin, qs)).body.data.items.map((x: any) => x.name).sort();
    expect(await names('q=DAKAR')).toEqual(['Collecte Dakar']);
    expect(await names('q=dakar')).toEqual(['Collecte Dakar']);
    expect(await names('q=pilote')).toEqual(['Pilote diaspora 100%']);
    expect(await names('q=100%25')).toEqual(['Pilote diaspora 100%']);
    expect(await names('q=%25')).toEqual(['Pilote diaspora 100%']);
    expect(await names('q=_')).toEqual([]);
    expect(await names('q=introuvable')).toEqual([]);
    expect(await names('q=%20%20')).toHaveLength(6); // espaces seuls : pas de filtre
    expect((await list(admin, `q=${'x'.repeat(101)}`)).status).toBe(400);
  });

  it('filtre par statut, seul ou avec la recherche', async () => {
    const admin = await fixtures(await mk('survey_admin'));
    const names = async (qs: string) => (await list(admin, qs)).body.data.items.map((x: any) => x.name).sort();
    expect(await names('status=active')).toEqual(['Voyageurs & mobilisation']);
    expect(await names('status=draft')).toEqual(['Collecte Dakar', 'Ouverte depuis mars', 'Sans dates']);
    expect(await names('status=closed')).toEqual(['Fin seule', 'Pilote diaspora 100%']);
    expect(await names('status=draft&q=mars')).toEqual(['Ouverte depuis mars']);
    expect(await names('status=closed&q=dakar')).toEqual([]);
    expect((await list(admin, 'status=archived')).status).toBe(400);
  });

  it('filtre par période : chevauchement, bornes incluses, campagne ouverte incluse, sans dates exclue', async () => {
    const admin = await fixtures(await mk('survey_admin'));
    const names = async (qs: string) => (await list(admin, qs)).body.data.items.map((x: any) => x.name).sort();
    // Fenêtre février 2025
    expect(await names('from=2025-02-01&to=2025-02-28')).toEqual(['Collecte Dakar']);
    // Bornes : la campagne finit le 31/01, la fenêtre commence le 31/01 : incluse ; le 01/02 : exclue.
    expect(await names('from=2025-01-31&to=2025-01-31')).toContain('Voyageurs & mobilisation');
    expect(await names('from=2025-02-01&to=2025-02-01')).not.toContain('Voyageurs & mobilisation');
    // Campagne ouverte (sans fin) : incluse pour toute fenêtre qui commence après son début ou le contient.
    expect(await names('from=2030-01-01&to=2030-12-31')).toEqual(['Ouverte depuis mars']);
    // Sans aucune date : jamais dans un filtre de période, toujours dans « toutes les périodes ».
    for (const qs of ['from=2000-01-01', 'to=2100-01-01', 'from=2000-01-01&to=2100-01-01']) expect(await names(qs)).not.toContain('Sans dates');
    expect(await names('')).toContain('Sans dates');
    // Début inconnu mais fin connue : « Fin seule » (finit le 15/01/2025).
    expect(await names('from=2025-01-15&to=2025-01-15')).toContain('Fin seule');
    expect(await names('from=2025-01-16&to=2025-01-20')).not.toContain('Fin seule');
    // Dates invalides
    for (const bad of ['from=2025-13-01', 'to=pas-une-date', 'from=2025-02-30', 'from=01/02/2025']) expect((await list(admin, bad)).status).toBe(400);
  });

  it('tri par nom et par période, direction, ordre stable, valeurs vides en dernier', async () => {
    const admin = await fixtures(await mk('survey_admin'));
    const names = async (qs: string) => (await list(admin, `${qs}&limit=50`)).body.data.items.map((x: any) => x.name);
    expect(await names('sort=name&dir=asc')).toEqual(['Collecte Dakar', 'Fin seule', 'Ouverte depuis mars', 'Pilote diaspora 100%', 'Sans dates', 'Voyageurs & mobilisation']);
    expect((await names('sort=name&dir=desc'))[0]).toBe('Voyageurs & mobilisation');
    const byPeriod = await names('sort=period&dir=asc');
    expect(byPeriod.slice(0, 4)).toEqual(['Pilote diaspora 100%', 'Voyageurs & mobilisation', 'Collecte Dakar', 'Ouverte depuis mars']);
    expect(byPeriod.slice(4).sort()).toEqual(['Fin seule', 'Sans dates']);
    expect((await names('sort=period&dir=desc')).slice(0, 2)).toEqual(['Ouverte depuis mars', 'Collecte Dakar']);
    expect((await list(admin, 'sort=colonne')).status).toBe(400);
    expect((await list(admin, 'dir=up')).status).toBe(400);
  });

  it('pagination : pages complètes sans doublon ni oubli, total stable, bornes validées', async () => {
    const admin = await fixtures(await mk('survey_admin'));
    const p1 = (await list(admin, 'limit=4&offset=0&sort=name&dir=asc')).body.data;
    const p2 = (await list(admin, 'limit=4&offset=4&sort=name&dir=asc')).body.data;
    expect([p1.total, p2.total]).toEqual([6, 6]);
    expect(p1.items).toHaveLength(4);
    expect(p2.items).toHaveLength(2);
    expect(new Set([...p1.items, ...p2.items].map((x: any) => x.id)).size).toBe(6);
    expect((await list(admin, 'limit=4&offset=60')).body.data.items).toEqual([]);
    expect((await list(admin, '')).body.data.limit).toBe(10);
    for (const bad of ['limit=0', 'limit=51', 'limit=x', 'offset=-1']) expect((await list(admin, bad)).status).toBe(400);
    // Le total suit les filtres (pas la page).
    const f = (await list(admin, 'status=draft&limit=1')).body.data;
    expect([f.total, f.items.length]).toEqual([3, 1]);
  });
});

describe('création et routes de modification supprimées', () => {
  it('crée un brouillon, journalise (sans IP), refuse noms vides ou doublons et dates incohérentes', async () => {
    const admin = await mk('survey_admin');
    const c = await newCampaign(admin, { name: '  Nouvelle campagne  ', description: ' Une description ', starts_on: '2026-01-10', ends_on: '2026-02-10' });
    expect(c).toMatchObject({ name: 'Nouvelle campagne', description: 'Une description', status: 'draft', starts_on: '2026-01-10', ends_on: '2026-02-10', interviews: 0 });
    const audit = await sql(`SELECT actor_role, action, target_id, metadata, ip FROM survey.audit_log WHERE action = 'campaign.created'`);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ actor_role: 'survey_admin', target_id: c.id, ip: null });
    for (const bad of [{}, { name: '' }, { name: 'ab' }, { name: 'x'.repeat(161) }, { name: 'Valide', description: 'd'.repeat(301) }, validBody({ name: 'Valide', starts_on: '2026-02-30' }), validBody({ name: 'Valide', starts_on: '2026-03-01', ends_on: '2026-02-01' }), validBody({ name: 'Sans date', starts_on: undefined }), validBody({ name: 'Sans fin', ends_on: undefined }), validBody({ name: 'Sans questionnaire', questionnaire_id: undefined })]) {
      const r = await api().post(B).set(H(admin)).send(bad);
      expect(r.status).toBe(400);
      expect(r.body.error).toBe(r.body.message);
    }
    expect((await api().post(B).set(H(admin)).send(validBody({ name: 'nouvelle CAMPAGNE' }))).status).toBe(409);
  });

  it('la modification générale d’une campagne n’existe plus (404) : rien n’est modifié, rien n’est journalisé', async () => {
    const admin = await mk('survey_admin');
    const c = await newCampaign(admin, { name: 'Initiale', starts_on: '2026-01-10', ends_on: '2026-02-10' });
    for (const body of [{ description: 'Décrite', name: 'Renommee' }, { ends_on: null }, { questionnaire_id: null }, {}]) {
      expect((await api().patch(`${B}/${c.id}`).set(H(admin)).send(body)).status).toBe(404);
    }
    expect((await api().patch(`${B}/${crypto.randomUUID()}`).set(H(admin)).send({ name: 'Inconnue' })).status).toBe(404);
    expect((await api().patch(`${B}/pas-un-uuid`).set(H(admin)).send({ name: 'Inconnue' })).status).toBe(404);
    const row = (await list(admin)).body.data.items.find((x: any) => x.id === c.id);
    expect(row).toMatchObject({ name: 'Initiale', description: null, starts_on: '2026-01-10', ends_on: '2026-02-10' });
    expect((await sql(`SELECT COUNT(*)::int AS n FROM survey.audit_log WHERE action = 'campaign.updated'`)).rows[0].n).toBe(0);
    // Seul l'objectif de collecte reste modifiable, sur un brouillon, par sa route dédiée.
    expect((await api().patch(`${B}/${c.id}/target`).set(H(admin)).send({ target_interviews: 50 })).status).toBe(200);
  });
});

describe('transitions de statut : plus de route, règles de la base', () => {
  it('POST /campaigns/:id/status n’existe plus (404) pour aucun statut ; aucun changement ni trace', async () => {
    const admin = await mk('survey_admin');
    const c = await newCampaign(admin, { name: 'Cycle de vie' });
    for (const status of ['active', 'closed', 'draft', 'archivée']) {
      expect((await api().post(`${B}/${c.id}/status`).set(H(admin)).send({ status })).status).toBe(404);
    }
    expect((await api().post(`${B}/${crypto.randomUUID()}/status`).set(H(admin)).send({ status: 'active' })).status).toBe(404);
    expect((await list(admin)).body.data.items.find((x: any) => x.id === c.id).status).toBe('draft');
    expect((await sql(`SELECT COUNT(*)::int AS n FROM survey.audit_log WHERE action = 'campaign.status_changed'`)).rows[0].n).toBe(0);
  });

  it('la base refuse d’activer une campagne sans questionnaire associé, et une deuxième campagne en cours ; accepte l’activation valide', async () => {
    const admin = await mk('survey_admin');
    await closeSeeded();
    const c = await newCampaign(admin, { name: 'Cycle de vie' });
    await sql(`UPDATE survey.campaigns SET questionnaire_id = NULL, questionnaire_version = NULL WHERE id = $1`, [c.id]);
    // Activer exige un questionnaire publié ET associé : en publier un ne suffit pas.
    await expect(setStatus(c.id, 'active')).rejects.toMatchObject({ code: '23000' });
    const qid = await publish(c.id);
    await expect(setStatus(c.id, 'active')).rejects.toMatchObject({ code: '23000' });
    await sql(`UPDATE survey.campaigns SET questionnaire_id = $2, questionnaire_version = 1 WHERE id = $1`, [c.id, qid]);
    await setStatus(c.id, 'active');
    expect((await list(admin)).body.data.items.find((x: any) => x.id === c.id).status).toBe('active');
    const other = await newCampaign(admin, { name: 'Seconde' });
    await expect(setStatus(other.id, 'active')).rejects.toMatchObject({ code: '23505', constraint: 'campaigns_single_active' });
    // Un statut hors liste est refusé par la base.
    await expect(setStatus(other.id, 'archivée')).rejects.toMatchObject({ code: '23514' });
  });

  it('terminer une campagne arrête la collecte, sans toucher aux entretiens déjà enregistrés', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    await insertResponse(seededCampaignId, inv.id);
    const body = interviewBody(seededQuestionnaireId, { client_uuid: crypto.randomUUID() });
    // Avant : le questionnaire est servi et un entretien complet est accepté.
    expect((await api().get(`${API}/questionnaires/active`).set(H(inv))).status).toBe(200);
    await closeSeeded();
    const refused = await api().post(`${API}/responses`).set(H(inv)).send(body);
    expect(refused.status).toBe(400);
    expect(refused.body.message).toMatch(/Unknown or unavailable questionnaire/);
    expect((await api().get(`${API}/questionnaires/active`).set(H(inv))).status).toBe(404);
    const row = (await list(admin)).body.data.items.find((x: any) => x.id === seededCampaignId);
    expect([row.status, row.interviews]).toEqual(['closed', 1]);
    expect((await sql(`SELECT COUNT(*)::int AS n FROM survey.responses`)).rows[0].n).toBe(1);
  });
});

describe('suppression : plus de route, conservation garantie par la base', () => {
  it('DELETE /campaigns/:id n’existe plus (404), pour un brouillon, la campagne en cours et un identifiant inconnu', async () => {
    const admin = await mk('survey_admin');
    const c = await newCampaign(admin, { name: 'À supprimer' });
    expect((await api().delete(`${B}/${c.id}`).set(H(admin))).status).toBe(404);
    expect((await api().delete(`${B}/${seededCampaignId}`).set(H(admin))).status).toBe(404);
    expect((await api().delete(`${B}/${crypto.randomUUID()}`).set(H(admin))).status).toBe(404);
    expect((await list(admin)).body.data.items.map((x: any) => x.id)).toEqual(expect.arrayContaining([c.id, seededCampaignId]));
    expect((await sql(`SELECT COUNT(*)::int AS n FROM survey.audit_log WHERE action = 'campaign.deleted'`)).rows[0].n).toBe(0);
  });

  it('le rôle applicatif ne peut supprimer aucune campagne (42501) ; le compte de test, lui, est arrêté par la clé étrangère ON DELETE RESTRICT', async () => {
    const inv = await mk('investigator');
    const c = (await sql(`INSERT INTO survey.campaigns (name, status) VALUES ('Protégée par la base', 'draft') RETURNING id`)).rows[0].id;
    await insertResponse(c, inv.id);
    await expect(getSurveyPool().query(`DELETE FROM survey.campaigns WHERE id = $1`, [c])).rejects.toMatchObject({ code: '42501' });
    // Le SQLSTATE d'un refus ON DELETE RESTRICT dépend de la version de PostgreSQL : 23503 (foreign_key_violation) jusqu'à la 17
    // (CI : postgres:16), 23001 (restrict_violation) à partir de la 18. Les deux sont légitimes ; on exige donc l'un des deux,
    // sur la contrainte attendue, et surtout la conservation de l'entretien (ci-dessous) et le type RESTRICT de la contrainte.
    const refused = await sql(`DELETE FROM survey.campaigns WHERE id = $1`, [c]).then(() => null, (e) => e);
    expect(refused).not.toBeNull();
    expect(['23503', '23001']).toContain(refused.code);
    expect(refused.constraint).toBe('responses_campaign_id_fkey');
    const fk = (await sql(`SELECT confdeltype FROM pg_constraint WHERE conname = 'responses_campaign_id_fkey'`)).rows[0].confdeltype;
    expect(fk).toBe('r'); // RESTRICT : ni suppression en cascade ('c'), ni détachement ('n')
    expect((await sql(`SELECT id FROM survey.campaigns WHERE id = $1`, [c])).rowCount).toBe(1);
    expect((await sql(`SELECT campaign_id FROM survey.responses WHERE campaign_id = $1`, [c])).rowCount).toBe(1);
  });
});

describe('migration 003', () => {
  it('se rejoue sans effet, ajoute description, la contrainte de dates et ne touche pas au schéma public', async () => {
    const before = (await sql(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`)).rows[0].n;
    const again = await runSurveyMigrations({ migratorUrl: migratorUrl() });
    expect(again.applied).toEqual([]);
    const cols = (await sql(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'survey' AND table_name = 'campaigns'`)).rows.map((r) => r.column_name);
    expect(cols).toContain('description');
    await expect(sql(`INSERT INTO survey.campaigns (name, starts_on, ends_on) VALUES ('Dates inversées', '2026-02-01', '2026-01-01')`)).rejects.toMatchObject({ code: '23514' });
    const after = (await sql(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`)).rows[0].n;
    expect(after).toBe(before);
    const fk = (await sql(`SELECT confdeltype FROM pg_constraint WHERE conname = 'responses_campaign_id_fkey'`)).rows[0].confdeltype;
    expect(fk).toBe('r'); // RESTRICT
  });
});
