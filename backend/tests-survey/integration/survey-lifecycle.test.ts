import { api, closeAll, resetData, resetSurveyDatabase, seed } from './harness';
import { API, interviewBody, mk, NIL_UUID, restoreAppEnv, sAuth, sql } from './helpers';

let questionnaireId = '';
let campaignId = '';

const today = () => new Date().toISOString().slice(0, 10);
const inDays = (n: number) => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10);

beforeAll(resetSurveyDatabase);
beforeEach(async () => {
  await resetData();
  restoreAppEnv();
  const s = await seed();
  questionnaireId = s.questionnaireId;
  campaignId = s.campaignId;
});
afterAll(closeAll);

/** Nouvelle campagne en brouillon (API), avec le questionnaire publié déjà seedé, objectif et période valides. */
async function draft(admin: { token: string }, name: string, over: Record<string, unknown> = {}) {
  const r = await api().post(`${API}/campaigns`).set(sAuth(admin))
    .send({ name, starts_on: today(), ends_on: inDays(30), questionnaire_id: questionnaireId, target_interviews: 20, ...over });
  expect(r.status).toBe(201);
  return r.body.data.id as string;
}
const act = (admin: { token: string }, id: string, action: string, body: object = {}) => api().post(`${API}/campaigns/${id}/${action}`).set(sAuth(admin)).send(body);
const assign = (admin: { token: string }, id: string, investigator_id: string, extra: object = {}) =>
  api().post(`${API}/campaigns/${id}/assignments`).set(sAuth(admin)).send({ investigator_id, ...extra });
const submit = (u: { token: string }, body: object) => api().post(`${API}/responses`).set(sAuth(u)).send(body);

describe('cycle de vie : prérequis d\'activation', () => {
  it('refuse d\'activer sans affectation, sans confirmation du consentement, sans objectif ni période — et liste tout ce qui manque', async () => {
    const admin = await mk('survey_admin');
    const id = await draft(admin, 'Campagne incomplète', { target_interviews: null });
    const r = await act(admin, id, 'activate');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('ACTIVATION_BLOCKED');
    const fields = r.body.errors.map((e: { field: string }) => e.field);
    expect(fields).toEqual(expect.arrayContaining(['target_missing', 'no_active_assignment', 'consent_confirmation_required']));
    expect((await sql(`SELECT status FROM survey.campaigns WHERE id = $1`, [id])).rows[0].status).toBe('draft');
  });

  it('active quand tout est réuni : statut, événement et audit (sans donnée personnelle)', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator', { assign: false });
    const id = await draft(admin, 'Campagne prête');
    expect((await assign(admin, id, inv.id)).status).toBe(201);
    const r = await act(admin, id, 'activate', { consent_validated: true });
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('active');
    expect((await sql(`SELECT event FROM survey.campaign_events WHERE campaign_id = $1`, [id])).rows.map((x) => x.event)).toEqual(['activated']);
    const audit = (await sql(`SELECT action, metadata FROM survey.audit_log WHERE target_id = $1 AND action = 'campaign.activated'`, [id])).rows;
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0].metadata)).not.toMatch(/@|email|password/i);
  });

  it('refuse une période déjà terminée', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator', { assign: false });
    const id = await draft(admin, 'Campagne périmée', { starts_on: inDays(-10), ends_on: inDays(-1) });
    await assign(admin, id, inv.id);
    const r = await act(admin, id, 'activate', { consent_validated: true });
    expect(r.status).toBe(409);
    expect(r.body.errors.map((e: { field: string }) => e.field)).toContain('period_ended');
  });

  it('une campagne d\'une autre enquête active en parallèle : plusieurs campagnes « en cours » sont permises', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator', { assign: false });
    const id = await draft(admin, 'Campagne parallèle');
    await assign(admin, id, inv.id);
    expect((await act(admin, id, 'activate', { consent_validated: true })).status).toBe(200);
    expect((await sql(`SELECT COUNT(*)::int AS n FROM survey.campaigns WHERE status = 'active'`)).rows[0].n).toBe(2); // V1 + celle-ci
  });
});

describe('cycle de vie : pause, reprise, clôture', () => {
  async function activeCampaign() {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator', { assign: false });
    const id = await draft(admin, 'Campagne de terrain');
    await assign(admin, id, inv.id);
    await act(admin, id, 'activate', { consent_validated: true });
    return { admin, inv, id };
  }

  it('en pause : la collecte est refusée proprement (409 CAMPAIGN_PAUSED), rien n\'est écrit ; à la reprise elle fonctionne', async () => {
    const { admin, inv, id } = await activeCampaign();
    expect((await act(admin, id, 'pause')).status).toBe(200);
    const blocked = await submit(inv, interviewBody(questionnaireId, { campaign_id: id }));
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('CAMPAIGN_PAUSED');
    expect((await sql(`SELECT COUNT(*)::int AS n FROM survey.responses`)).rows[0].n).toBe(0);
    expect((await act(admin, id, 'resume')).status).toBe(200);
    expect((await submit(inv, interviewBody(questionnaireId, { campaign_id: id }))).status).toBe(201);
  });

  it('la clôture est définitive : plus de reprise, d\'activation ni d\'affectation', async () => {
    const { admin, id } = await activeCampaign();
    expect((await act(admin, id, 'close')).status).toBe(200);
    for (const a of ['activate', 'pause', 'resume', 'close']) {
      const r = await act(admin, id, a, { consent_validated: true });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('INVALID_TRANSITION');
    }
    const inv2 = await mk('investigator', { assign: false });
    expect((await assign(admin, id, inv2.id)).status).toBe(409);
  });

  it('transitions interdites : un brouillon ne se met pas en pause, une campagne en cours ne se réactive pas', async () => {
    const admin = await mk('survey_admin');
    const id = await draft(admin, 'Brouillon');
    expect((await act(admin, id, 'pause')).body.code).toBe('INVALID_TRANSITION');
    expect((await act(admin, id, 'close')).body.code).toBe('INVALID_TRANSITION');
    expect((await act(admin, campaignId, 'activate', { consent_validated: true })).body.code).toBe('INVALID_TRANSITION');
  });

  it('la base elle-même refuse une transition interdite, même en SQL direct', async () => {
    const { admin, id } = await activeCampaign();
    await act(admin, id, 'close');
    await expect(sql(`UPDATE survey.campaigns SET status = 'active' WHERE id = $1`, [id])).rejects.toThrow(/not allowed/);
    await expect(sql(`UPDATE survey.campaigns SET status = 'draft' WHERE id = $1`, [campaignId])).rejects.toThrow(/not allowed/);
  });
});

describe('cycle de vie : droits', () => {
  it('seul l\'administrateur pilote le cycle de vie, les affectations et les zones ; sans jeton : 401', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const inv = await mk('investigator');
    const id = await draft(admin, 'Droits');
    for (const u of [sup, inv]) {
      expect((await act(u, id, 'activate', { consent_validated: true })).status).toBe(403);
      expect((await assign(u, id, inv.id)).status).toBe(403);
      expect((await api().post(`${API}/zones`).set(sAuth(u)).send({ name: 'Zone interdite' })).status).toBe(403);
      expect((await api().put(`${API}/campaigns/${id}/quotas`).set(sAuth(u)).send({ quotas: [] })).status).toBe(403);
    }
    expect((await api().post(`${API}/campaigns/${id}/activate`).send({})).status).toBe(401);
    expect((await act(admin, NIL_UUID, 'pause')).status).toBe(404);
  });
});

describe('affectations et collecte', () => {
  it('un enquêteur non affecté ne peut ni lire le questionnaire ni répondre (403 NOT_ASSIGNED)', async () => {
    const stranger = await mk('investigator', { assign: false });
    expect((await api().get(`${API}/questionnaires/active`).set(sAuth(stranger))).status).toBe(404);
    const r = await submit(stranger, interviewBody(questionnaireId));
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('NOT_ASSIGNED');
    expect((await sql(`SELECT COUNT(*)::int AS n FROM survey.responses`)).rows[0].n).toBe(0);
  });

  it('affecter un superviseur, un administrateur ou un enquêteur suspendu est refusé', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const inv = await mk('investigator', { assign: false });
    await sql(`UPDATE survey.accounts SET status = 'suspended' WHERE id = $1`, [inv.id]);
    expect((await assign(admin, campaignId, sup.id)).status).toBe(404);
    expect((await assign(admin, campaignId, admin.id)).status).toBe(404);
    const r = await assign(admin, campaignId, inv.id);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('INVESTIGATOR_NOT_ACTIVE');
  });

  it('retirer une affectation coupe l\'accès ; la rouvrir le rétablit (même ligne, historique conservé)', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator', { assign: false });
    const a = await assign(admin, campaignId, inv.id, { target_interviews: 5 });
    expect(a.status).toBe(201);
    expect((await submit(inv, interviewBody(questionnaireId))).status).toBe(201);
    expect((await api().post(`${API}/campaigns/${campaignId}/assignments/${a.body.data.id}/end`).set(sAuth(admin))).status).toBe(200);
    expect((await submit(inv, interviewBody(questionnaireId))).body.code).toBe('NOT_ASSIGNED');
    const again = await assign(admin, campaignId, inv.id, { target_interviews: 8 });
    expect(again.body.data.id).toBe(a.body.data.id);
    expect((await submit(inv, interviewBody(questionnaireId))).status).toBe(201);
    expect((await sql(`SELECT COUNT(*)::int AS n FROM survey.campaign_assignments`)).rows[0].n).toBe(1);
  });

  it('plusieurs campagnes affectées : campaign_id obligatoire (409 CAMPAIGN_REQUIRED), puis la bonne campagne reçoit l\'entretien', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator'); // affecté à la campagne V1
    const id2 = await draft(admin, 'Seconde campagne');
    await assign(admin, id2, inv.id);
    await act(admin, id2, 'activate', { consent_validated: true });
    const need = await api().get(`${API}/questionnaires/active`).set(sAuth(inv));
    expect(need.status).toBe(409);
    expect(need.body.code).toBe('CAMPAIGN_REQUIRED');
    const ok = await api().get(`${API}/questionnaires/active?campaign_id=${id2}`).set(sAuth(inv));
    expect(ok.status).toBe(200);
    expect(ok.body.data.campaign_id).toBe(id2);
    const r = await submit(inv, interviewBody(questionnaireId, { campaign_id: id2 }));
    expect(r.status).toBe(201);
    expect(r.body.data.campaign_id).toBe(id2);
  });

  it('hors période : une campagne qui n\'a pas encore commencé refuse la collecte (409 CAMPAIGN_OUT_OF_PERIOD)', async () => {
    const inv = await mk('investigator');
    await sql(`UPDATE survey.campaigns SET starts_on = $2, ends_on = $3 WHERE id = $1`, [campaignId, inDays(5), inDays(20)]);
    expect((await api().get(`${API}/questionnaires/active`).set(sAuth(inv))).status).toBe(404);
    const r = await submit(inv, interviewBody(questionnaireId));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('CAMPAIGN_OUT_OF_PERIOD');
  });

  it('la base refuse d\'affecter un compte qui n\'est pas un enquêteur, même en SQL direct', async () => {
    const sup = await mk('supervisor');
    await expect(sql(`INSERT INTO survey.campaign_assignments (campaign_id, investigator_id) VALUES ($1, $2)`, [campaignId, sup.id])).rejects.toThrow(/only an investigator/);
  });
});

describe('avancement et « mes campagnes »', () => {
  it('l\'administrateur voit tout, un superviseur seulement son équipe, un enquêteur est refusé ; compteurs exacts', async () => {
    const admin = await mk('survey_admin');
    const supA = await mk('supervisor');
    const supB = await mk('supervisor');
    const a1 = await mk('investigator', { supervisor_id: supA.id });
    const a2 = await mk('investigator', { supervisor_id: supA.id });
    const b1 = await mk('investigator', { supervisor_id: supB.id });
    await assign(admin, campaignId, a1.id, { target_interviews: 3 });
    for (let i = 0; i < 2; i++) expect((await submit(a1, interviewBody(questionnaireId))).status).toBe(201);
    expect((await submit(b1, interviewBody(questionnaireId))).status).toBe(201);

    const all = await api().get(`${API}/campaigns/${campaignId}/progress`).set(sAuth(admin));
    expect(all.status).toBe(200);
    expect(all.body.data.scope).toBe('all');
    expect(all.body.data.interviews).toBe(3);
    expect(all.body.data.investigators).toHaveLength(3);
    expect(all.body.data.investigators.find((x: { investigator_id: string }) => x.investigator_id === a1.id).interviews).toBe(2);
    expect(all.body.data.investigators.find((x: { investigator_id: string }) => x.investigator_id === a2.id).interviews).toBe(0);

    const team = await api().get(`${API}/campaigns/${campaignId}/progress`).set(sAuth(supA));
    expect(team.body.data.scope).toBe('team');
    expect(team.body.data.investigators.map((x: { investigator_id: string }) => x.investigator_id).sort()).toEqual([a1.id, a2.id].sort());
    expect(team.body.data.zones).toBeUndefined();
    const other = await api().get(`${API}/campaigns/${campaignId}/progress`).set(sAuth(supB));
    expect(other.body.data.investigators.map((x: { investigator_id: string }) => x.investigator_id)).toEqual([b1.id]);

    expect((await api().get(`${API}/campaigns/${campaignId}/progress`).set(sAuth(a1))).status).toBe(403);
    expect((await api().get(`${API}/campaigns/${NIL_UUID}/progress`).set(sAuth(admin))).status).toBe(404);
    // Aucune identité de répondant dans la réponse.
    expect(JSON.stringify(all.body)).not.toMatch(/first_name|last_name|contact/);
  });

  it('« mes campagnes » : l\'enquêteur ne voit que ses affectations, avec son propre avancement et son objectif', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator', { assign: false });
    const other = await mk('investigator');
    await assign(admin, campaignId, inv.id, { target_interviews: 7 });
    await submit(inv, interviewBody(questionnaireId));
    await submit(other, interviewBody(questionnaireId));
    const r = await api().get(`${API}/me/campaigns`).set(sAuth(inv));
    expect(r.status).toBe(200);
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0]).toMatchObject({ id: campaignId, interviews: 1, target_interviews: 7, status: 'active' });
    expect((await api().get(`${API}/me/campaigns`).set(sAuth(admin))).status).toBe(403);
    // Un superviseur voit les campagnes de son équipe, sans compteur individuel.
    const sup = await mk('supervisor');
    await sql(`UPDATE survey.accounts SET supervisor_id = $2 WHERE id = $1`, [inv.id, sup.id]);
    const s = await api().get(`${API}/me/campaigns`).set(sAuth(sup));
    expect(s.status).toBe(200);
    expect(s.body.data.map((c: { id: string }) => c.id)).toEqual([campaignId]);
    expect(s.body.data[0].interviews).toBeUndefined();
    const stranger = await mk('supervisor');
    expect((await api().get(`${API}/me/campaigns`).set(sAuth(stranger))).body.data).toEqual([]);
  });
});

describe('zones et objectifs par zone', () => {
  it('crée une hiérarchie, refuse les doublons (casse et accents ignorés) et plus de 4 niveaux, renomme', async () => {
    const admin = await mk('survey_admin');
    const z = (body: object) => api().post(`${API}/zones`).set(sAuth(admin)).send(body);
    const region = await z({ name: 'Dakar' });
    expect(region.status).toBe(201);
    expect(region.body.data.level).toBe(1);
    expect((await z({ name: 'DAKAR' })).body.code).toBe('ZONE_EXISTS');
    const dept = await z({ name: 'Plateau', parent_id: region.body.data.id });
    expect(dept.body.data.level).toBe(2);
    const same = await z({ name: 'Plateau', parent_id: region.body.data.id });
    expect(same.status).toBe(409);
    let parent = dept.body.data.id;
    for (const n of ['Niveau 3', 'Niveau 4']) parent = (await z({ name: n, parent_id: parent })).body.data.id;
    expect((await z({ name: 'Niveau 5', parent_id: parent })).body.code).toBe('ZONE_TOO_DEEP');
    const renamed = await api().patch(`${API}/zones/${dept.body.data.id}`).set(sAuth(admin)).send({ name: 'Plateau-Centre' });
    expect(renamed.status).toBe(200);
    expect((await api().get(`${API}/zones`).set(sAuth(admin))).body.data.length).toBe(4);
    expect((await z({ name: 'x', parent_id: NIL_UUID })).status).toBe(400);
  });

  it('objectifs par zone et avancement par zone (vue administrateur)', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator', { assign: false });
    const zone = (await api().post(`${API}/zones`).set(sAuth(admin)).send({ name: 'Médina' })).body.data.id;
    await assign(admin, campaignId, inv.id, { zone_id: zone });
    await submit(inv, interviewBody(questionnaireId));
    const q = await api().put(`${API}/campaigns/${campaignId}/quotas`).set(sAuth(admin)).send({ quotas: [{ zone_id: zone, target_interviews: 10 }] });
    expect(q.status).toBe(200);
    const p = await api().get(`${API}/campaigns/${campaignId}/progress`).set(sAuth(admin));
    expect(p.body.data.zones).toEqual([expect.objectContaining({ zone_name: 'Médina', target_interviews: 10, interviews: 1 })]);
    const dup = await api().put(`${API}/campaigns/${campaignId}/quotas`).set(sAuth(admin)).send({ quotas: [{ zone_id: zone, target_interviews: 1 }, { zone_id: zone, target_interviews: 2 }] });
    expect(dup.status).toBe(400);
  });
});
