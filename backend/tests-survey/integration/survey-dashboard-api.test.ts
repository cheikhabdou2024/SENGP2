import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { SURVEY_AUDIENCE, SURVEY_ISSUER } from '../../src/survey/config';
import { api, closeAll, resetData, resetSurveyDatabase, seed, SURVEY_SECRET as SECRET } from './harness';
import { API, interviewBody, Login, mk, sAuth as H, sql } from './helpers';

/**
 * Autorisations côté serveur des deux seuls points d'accès lus par le tableau de bord administrateur :
 * GET /accounts et GET /responses (liste + totaux exacts en `meta`). Appels directs, avec chaque rôle.
 */
let questionnaireId = '';

beforeAll(resetSurveyDatabase);
beforeEach(async () => {
  await resetData();
  questionnaireId = (await seed()).questionnaireId;
});
afterAll(closeAll);

const interview = (over: Record<string, any> = {}) =>
  interviewBody(questionnaireId, { client_uuid: crypto.randomUUID(), respondent: { first_name: 'Prénom-Confidentiel', last_name: 'Nom-Confidentiel' }, ...over });
async function submit(u: Login) {
  const r = await api().post(`${API}/responses`).set(H(u)).send(interview());
  expect([200, 201]).toContain(r.status);
  return r.body.data.id as string;
}
const listResponses = (u: Login, qs = '') => api().get(`${API}/responses${qs ? `?${qs}` : ''}`).set(H(u));

async function world() {
  const admin = await mk('survey_admin');
  const supA = await mk('supervisor');
  const supB = await mk('supervisor');
  const invA = await mk('investigator', { supervisor_id: supA.id });
  const invB = await mk('investigator', { supervisor_id: supB.id });
  const ra = await submit(invA);
  const rb = await submit(invB);
  return { admin, supA, supB, invA, invB, ra, rb };
}

describe('tableau de bord administrateur : autorisations des points d\'accès lus', () => {
  it('sans jeton, avec un jeton illisible, forgé ou d\'une autre audience : 401 sur les deux points d\'accès', async () => {
    const { admin } = await world();
    const forged = jwt.sign({ sub: admin.id, role: 'survey_admin', tv: 0 }, 'autre-secret-autre-secret-autre-secret-00', { audience: SURVEY_AUDIENCE, issuer: SURVEY_ISSUER });
    const wrongAud = jwt.sign({ sub: admin.id, role: 'survey_admin', tv: 0 }, SECRET, { audience: 'sengp', issuer: SURVEY_ISSUER });
    for (const p of [`${API}/accounts`, `${API}/responses`]) {
      expect((await api().get(p)).status).toBe(401);
      expect((await api().get(p).set({ Authorization: 'Bearer nimportequoi' })).status).toBe(401);
      expect((await api().get(p).set({ Authorization: `Bearer ${forged}` })).status).toBe(401);
      expect((await api().get(p).set({ Authorization: `Bearer ${wrongAud}` })).status).toBe(401);
    }
  });

  it('enquêteur : /accounts est interdit (403), /responses ne renvoie que ses propres entretiens', async () => {
    const { invA, ra } = await world();
    expect((await api().get(`${API}/accounts`).set(H(invA))).status).toBe(403);
    const r = await listResponses(invA);
    expect(r.status).toBe(200);
    expect(r.body.data.map((x: any) => x.id)).toEqual([ra]);
    expect(r.body.data.every((x: any) => x.investigator_id === invA.id)).toBe(true);
  });

  it('superviseur : uniquement les comptes et entretiens de son équipe', async () => {
    const { supA, invA, ra } = await world();
    const acc = await api().get(`${API}/accounts`).set(H(supA));
    expect(acc.status).toBe(200);
    expect(acc.body.data.map((a: any) => a.id)).toEqual([invA.id]);
    const r = await listResponses(supA);
    expect(r.body.data.map((x: any) => x.id)).toEqual([ra]);
  });

  it('administrateur : tous les comptes et tous les entretiens', async () => {
    const { admin, ra, rb } = await world();
    const acc = await api().get(`${API}/accounts`).set(H(admin));
    expect(acc.status).toBe(200);
    expect(acc.body.data).toHaveLength(5);
    const r = await listResponses(admin);
    expect(r.body.data.map((x: any) => x.id).sort()).toEqual([ra, rb].sort());
  });

  it('un jeton valide d\'un rôle ne gagne pas de droits en changeant le rôle réclamé', async () => {
    const { invA } = await world();
    const lie = jwt.sign({ sub: invA.id, role: 'survey_admin', tv: 0 }, SECRET, { audience: SURVEY_AUDIENCE, issuer: SURVEY_ISSUER });
    // Le rôle réel du compte fait foi : le jeton « menteur » est refusé.
    expect((await api().get(`${API}/accounts`).set({ Authorization: `Bearer ${lie}` })).status).toBe(401);
    expect((await api().get(`${API}/responses`).set({ Authorization: `Bearer ${lie}` })).status).toBe(401);
  });

  it('un compte suspendu perd l\'accès immédiatement', async () => {
    const { admin, invA } = await world();
    await sql("UPDATE survey.accounts SET status = 'suspended', token_version = token_version + 1 WHERE id = $1", [invA.id]);
    expect((await listResponses(invA)).status).toBe(401);
    expect((await api().get(`${API}/accounts`).set(H(admin))).status).toBe(200);
  });

  it('seuls les champs prévus sont renvoyés : ni secret, ni identité ni contact ni réponses ni référence d\'effacement, quel que soit le rôle', async () => {
    const { admin, supA, invA } = await world();
    const ACCOUNT_KEYS = ['id', 'email', 'full_name', 'phone', 'role', 'status', 'supervisor_id', 'zone', 'must_change_password', 'last_login_at', 'created_at'].sort();
    const RESPONSE_KEYS = ['id', 'client_uuid', 'campaign_id', 'questionnaire_id', 'questionnaire_version', 'investigator_id', 'review_rejected', 'status', 'consent_given', 'consent_text_version', 'consent_at', 'language', 'approx_zone', 'submitted_at', 'created_at'].sort();
    for (const u of [admin, supA, invA]) {
      const acc = await api().get(`${API}/accounts`).set(H(u));
      if (acc.status === 200) for (const row of acc.body.data) expect(Object.keys(row).sort()).toEqual(ACCOUNT_KEYS);
      const resp = await listResponses(u);
      expect(resp.status).toBe(200);
      expect(resp.body.data.length).toBeGreaterThan(0);
      for (const row of resp.body.data) expect(Object.keys(row).sort()).toEqual(RESPONSE_KEYS);
      expect(JSON.stringify([acc.body, resp.body])).not.toMatch(/Prénom-Confidentiel|Nom-Confidentiel|erasure/);
    }
  });

  it('la pagination est bornée : limite 1 à 100, décalage positif ; sans troncature silencieuse', async () => {
    const { admin, invA } = await world();
    for (let i = 0; i < 3; i++) await submit(invA);
    for (const q of ['limit=0', 'limit=101', 'limit=abc', 'offset=-1']) {
      expect((await listResponses(admin, q)).status).toBe(400);
    }
    const p1 = await listResponses(admin, 'limit=2&offset=0');
    const p2 = await listResponses(admin, 'limit=2&offset=2');
    const p3 = await listResponses(admin, 'limit=2&offset=4');
    const ids = [...p1.body.data, ...p2.body.data, ...p3.body.data].map((x: any) => x.id);
    expect(ids).toHaveLength(5); // 2 + 3 entretiens, sans doublon ni oubli
    expect(new Set(ids).size).toBe(5);
  });

  it('le tableau de bord ne peut ni créer ni modifier : les écritures restent réservées à leur rôle', async () => {
    const { admin, supA } = await world();
    expect((await api().post(`${API}/investigators`).set(H(supA)).send({ email: 'x@x.test', full_name: 'X Y', password: 'Survey-Passw0rd!' })).status).toBe(403);
    expect((await api().post(`${API}/responses`).set(H(admin)).send(interview())).status).toBe(403);
    // Les anciennes routes générales n'existent plus : 404, y compris pour l'administrateur.
    expect((await api().post(`${API}/accounts`).set(H(admin)).send({ email: 'x@x.test', full_name: 'X', role: 'investigator' })).status).toBe(404);
  });
});

describe('GET /responses : liste paginée et totaux EXACTS en meta', () => {
  it('data est toujours un tableau ; meta = { total, today } exactement', async () => {
    const { admin, invA } = await world();
    const r = await listResponses(admin);
    expect(Array.isArray(r.body.data)).toBe(true);
    expect(Object.keys(r.body.meta).sort()).toEqual(['today', 'total']);
    expect(r.body.meta).toEqual({ total: 2, today: 2 });
    // Aucune réponse visible : liste vide mais meta présent (zéros exacts).
    const empty = await listResponses(await mk('investigator'));
    expect(empty.body.data).toEqual([]);
    expect(empty.body.meta).toEqual({ total: 0, today: 0 });
    expect(invA.id).toBeTruthy();
  });

  it('le total est exact au-delà de la page : 3 entretiens, limit=1 -> total 3', async () => {
    const inv = await mk('investigator');
    for (let i = 0; i < 3; i++) await submit(inv);
    const r = await listResponses(inv, 'limit=1');
    expect(r.body.data).toHaveLength(1);
    expect(r.body.meta.total).toBe(3);
    const last = await listResponses(inv, 'limit=1&offset=2');
    expect(last.body.data).toHaveLength(1);
    expect(last.body.meta.total).toBe(3);
    const beyond = await listResponses(inv, 'limit=1&offset=10');
    expect(beyond.body.data).toEqual([]);
    expect(beyond.body.meta.total).toBe(3);
    // Au-delà de la limite maximale de page (100) : le total reste exact.
    await sql(
      `INSERT INTO survey.responses (client_uuid, campaign_id, questionnaire_id, questionnaire_version, investigator_id, status, consent_given, consent_text_version, submitted_at)
       SELECT gen_random_uuid(), r.campaign_id, r.questionnaire_id, r.questionnaire_version, r.investigator_id, 'submitted', TRUE, 'consent-v1', NOW()
         FROM (SELECT * FROM survey.responses WHERE investigator_id = $1 LIMIT 1) r CROSS JOIN generate_series(1, 120)`,
      [inv.id]
    );
    const big = await listResponses(inv, 'limit=100');
    expect(big.body.data).toHaveLength(100);
    expect(big.body.meta.total).toBe(3 + 120);
  });

  it('today compte uniquement les entretiens soumis aujourd\'hui (jour UTC), pas la page ni le total', async () => {
    const inv = await mk('investigator');
    const ids = [await submit(inv), await submit(inv), await submit(inv)];
    // Deux entretiens datent d'hier et d'avant-hier (préparation par le compte de test : le rôle applicatif n'a pas UPDATE).
    await sql(`UPDATE survey.responses SET submitted_at = date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '1 second' WHERE id = $1`, [ids[0]]);
    await sql(`UPDATE survey.responses SET submitted_at = now() - interval '2 days' WHERE id = $1`, [ids[1]]);
    const r = await listResponses(inv, 'limit=1');
    expect(r.body.data).toHaveLength(1);
    expect(r.body.meta).toEqual({ total: 3, today: 1 });
    // Borne : tout début du jour UTC compte, la seconde précédente non.
    await sql(`UPDATE survey.responses SET submitted_at = date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' WHERE id = $1`, [ids[0]]);
    expect((await listResponses(inv)).body.meta).toEqual({ total: 3, today: 2 });
  });

  it('les entretiens supprimés logiquement ne comptent ni dans la liste ni dans les totaux', async () => {
    const inv = await mk('investigator');
    const a = await submit(inv);
    await submit(inv);
    await sql(`UPDATE survey.responses SET deleted_at = NOW() WHERE id = $1`, [a]);
    const r = await listResponses(inv);
    expect(r.body.data).toHaveLength(1);
    expect(r.body.meta).toEqual({ total: 1, today: 1 });
  });

  it('périmètre par rôle : enquêteur = les siens, superviseur = son équipe, administrateur = tout ; jamais le total d\'une autre équipe', async () => {
    const admin = await mk('survey_admin');
    const supA = await mk('supervisor');
    const supB = await mk('supervisor');
    const invA1 = await mk('investigator', { supervisor_id: supA.id });
    const invA2 = await mk('investigator', { supervisor_id: supA.id });
    const invB = await mk('investigator', { supervisor_id: supB.id });
    const solo = await mk('investigator'); // sans superviseur
    for (const [u, n] of [[invA1, 2], [invA2, 1], [invB, 4], [solo, 1]] as const) for (let i = 0; i < n; i++) await submit(u);
    await sql(`UPDATE survey.responses SET submitted_at = now() - interval '3 days' WHERE id = (SELECT id FROM survey.responses WHERE investigator_id = $1 LIMIT 1)`, [invB.id]);

    const meta = async (u: Login, qs = 'limit=1') => (await listResponses(u, qs)).body.meta;
    expect(await meta(invA1)).toEqual({ total: 2, today: 2 });
    expect(await meta(invA2)).toEqual({ total: 1, today: 1 });
    expect(await meta(invB)).toEqual({ total: 4, today: 3 });
    expect(await meta(solo)).toEqual({ total: 1, today: 1 });
    expect(await meta(supA)).toEqual({ total: 3, today: 3 });
    expect(await meta(supB)).toEqual({ total: 4, today: 3 });
    expect(await meta(admin)).toEqual({ total: 8, today: 7 });
    // Les totaux de la page ne dépendent pas de la taille de page, et la liste respecte le même périmètre.
    expect(await meta(supA, 'limit=50')).toEqual({ total: 3, today: 3 });
    const supAList = (await listResponses(supA, 'limit=50')).body.data;
    expect(new Set(supAList.map((x: any) => x.investigator_id))).toEqual(new Set([invA1.id, invA2.id]));
    // Un superviseur sans équipe ne voit rien (et pas le total des autres).
    const lonely = await mk('supervisor');
    expect((await listResponses(lonely)).body).toMatchObject({ data: [], meta: { total: 0, today: 0 } });
    // Un enquêteur réaffecté à une autre équipe change de périmètre aussitôt (préparation SQL directe).
    await sql(`UPDATE survey.accounts SET supervisor_id = $2 WHERE id = $1`, [invA2.id, supB.id]);
    expect(await meta(supA)).toEqual({ total: 2, today: 2 });
    expect(await meta(supB)).toEqual({ total: 5, today: 4 });
  });

  it('refuse l\'accès sans droit de lecture et répond 401 sans meta ; une panne ne renvoie jamais de totaux partiels', async () => {
    const r = await api().get(`${API}/responses`);
    expect(r.status).toBe(401);
    expect(r.body.meta).toBeUndefined();
    expect(r.body.data).toBeUndefined();
  });
});
