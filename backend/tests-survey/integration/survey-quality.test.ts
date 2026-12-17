import crypto from 'crypto';
import { api, closeAll, resetData, resetSurveyDatabase, seed } from './harness';
import { API, base, interviewBody, mk, NIL_UUID, restoreAppEnv, sAuth, sql } from './helpers';

let questionnaireId = '';
let campaignId = '';

beforeAll(resetSurveyDatabase);
beforeEach(async () => {
  await resetData();
  restoreAppEnv();
  process.env.SURVEY_ODD_HOURS_CHECK = 'off'; // le résultat des tests ne doit pas dépendre de l'heure à laquelle ils tournent
  const s = await seed();
  questionnaireId = s.questionnaireId;
  campaignId = s.campaignId;
});
afterAll(async () => {
  delete process.env.SURVEY_ODD_HOURS_CHECK;
  await closeAll();
});

const submit = (u: { token: string }, over: Record<string, any> = {}) => api().post(`${API}/responses`).set(sAuth(u)).send(interviewBody(questionnaireId, over));
const startedAgo = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
/** Entretien plausible (5 minutes) d'une personne identifiée par son nom. */
const person = (first: string, last: string, over: Record<string, any> = {}) =>
  ({ respondent: { first_name: first, last_name: last }, started_at: startedAgo(300), ...over });
const flagsOf = async (responseId: string) =>
  (await sql(`SELECT reason_code FROM survey.response_reviews WHERE response_id = $1 AND reviewer_id IS NULL ORDER BY id`, [responseId])).rows.map((r) => r.reason_code as string);
const review = (u: { token: string }, id: string, body: object) => api().post(`${API}/reviews/responses/${id}`).set(sAuth(u)).send(body);
const queue = (u: { token: string }, qs = '') => api().get(`${API}/reviews/queue${qs}`).set(sAuth(u));

/** Équipe de test : un administrateur, deux superviseurs, un enquêteur chez chacun. */
async function team() {
  const admin = await mk('survey_admin');
  const supA = await mk('supervisor');
  const supB = await mk('supervisor');
  const invA = await mk('investigator', { supervisor_id: supA.id });
  const invB = await mk('investigator', { supervisor_id: supB.id });
  return { admin, supA, supB, invA, invB };
}

describe('signalements automatiques à la soumission', () => {
  it('un entretien trop rapide est signalé (revue automatique, ajout seul), sans être bloqué ni modifié', async () => {
    const inv = await mk('investigator');
    const r = await submit(inv, person('Awa', 'Diop', { started_at: startedAgo(10) }));
    expect(r.status).toBe(201);
    expect(r.body.data.status).toBe('submitted');
    expect(await flagsOf(r.body.data.id)).toContain('too_fast');
    const rows = (await sql(`SELECT reviewer_id, decision FROM survey.response_reviews WHERE response_id = $1`, [r.body.data.id])).rows;
    for (const x of rows) expect(x).toEqual({ reviewer_id: null, decision: 'flagged' });
  });

  it('un entretien plausible n\'est signalé ni « trop rapide » ni « doublon »', async () => {
    const inv = await mk('investigator');
    const r = await submit(inv, person('Bineta', 'Sow'));
    const flags = await flagsOf(r.body.data.id);
    expect(flags).not.toContain('too_fast');
    expect(flags).not.toContain('probable_duplicate');
  });

  it('doublon probable : même personne (casse et accents ignorés) dans la même campagne sur 24 h ; le premier n\'est pas signalé', async () => {
    const inv = await mk('investigator');
    const first = await submit(inv, person('Élodie', 'Faye'));
    const second = await submit(inv, person('ELODIE', 'faye'));
    const other = await submit(inv, person('Élodie', 'Ndiaye'));
    expect(await flagsOf(first.body.data.id)).not.toContain('probable_duplicate');
    expect(await flagsOf(second.body.data.id)).toContain('probable_duplicate');
    expect(await flagsOf(other.body.data.id)).not.toContain('probable_duplicate');
    // Au-delà de 24 h, ce n'est plus un doublon probable.
    await sql(`UPDATE survey.responses SET submitted_at = NOW() - INTERVAL '30 hours' WHERE id = $1`, [first.body.data.id]);
    const third = await submit(inv, person('Élodie', 'Faye', { client_uuid: crypto.randomUUID() }));
    expect(await flagsOf(third.body.data.id)).toContain('probable_duplicate'); // le deuxième (récent) existe toujours
  });

  it('le renvoi idempotent d\'un entretien ne crée aucun signalement supplémentaire', async () => {
    const inv = await mk('investigator');
    const body = interviewBody(questionnaireId, person('Moussa', 'Ba', { started_at: startedAgo(5) }));
    const a = await api().post(`${API}/responses`).set(sAuth(inv)).send(body);
    const before = (await flagsOf(a.body.data.id)).length;
    const b = await api().post(`${API}/responses`).set(sAuth(inv)).send(body);
    expect(b.status).toBe(200);
    expect((await flagsOf(a.body.data.id)).length).toBe(before);
  });
});

describe('file de contrôle : périmètre et contenu', () => {
  it('l\'administrateur voit tout, chaque superviseur seulement son équipe, l\'enquêteur est refusé ; les signalés d\'abord', async () => {
    const { admin, supA, supB, invA, invB } = await team();
    const ok1 = await submit(invA, person('Aa', 'Un'));
    const fast = await submit(invA, person('Bb', 'Deux', { started_at: startedAgo(5) }));
    const other = await submit(invB, person('Cc', 'Trois'));
    const all = await queue(admin);
    expect(all.status).toBe(200);
    expect(all.body.data.total).toBe(3);
    expect(all.body.data.items[0].id).toBe(fast.body.data.id); // signalé en premier
    expect(all.body.data.items[0].flags).toContain('too_fast');
    const a = await queue(supA);
    expect(a.body.data.items.map((i: { id: string }) => i.id).sort()).toEqual([ok1.body.data.id, fast.body.data.id].sort());
    expect((await queue(supB)).body.data.items.map((i: { id: string }) => i.id)).toEqual([other.body.data.id]);
    expect((await queue(invA)).status).toBe(403);
    expect((await api().get(`${API}/reviews/queue`)).status).toBe(401);
    expect((await queue(admin, '?flagged=1')).body.data.items.every((i: { flags: string[] }) => i.flags.length > 0)).toBe(true);
    expect((await queue(admin, `?campaign_id=${NIL_UUID}`)).body.data.total).toBe(0);
    // Aucune identité ni aucun contact de répondant dans la file.
    expect(JSON.stringify(all.body)).not.toMatch(/"Aa"|"Un"|first_name|last_name|contact_value|"contact"/);
  });

  it('détail : réponses lisibles (libellés), signalements, historique ; sans identité ni contact ; hors périmètre = 404', async () => {
    const { admin, supA, supB, invA } = await team();
    const r = await submit(invA, person('Fatou', 'Secrète', { started_at: startedAgo(5), answers: { ...base.answers, q14: { selected: ['oui'] } }, contact: '+221700000000' }));
    const id = r.body.data.id;
    const d = await api().get(`${API}/reviews/responses/${id}`).set(sAuth(supA));
    expect(d.status).toBe(200);
    expect(d.body.data.answers.length).toBeGreaterThanOrEqual(8);
    expect(d.body.data.answers[0]).toMatchObject({ number: 1, label: expect.any(String), selected: [expect.any(String)] });
    expect(d.body.data.flags).toContain('too_fast');
    expect(d.body.data.history[0]).toMatchObject({ decision: 'flagged', reason_code: 'too_fast', reviewer_name: null });
    expect(JSON.stringify(d.body)).not.toMatch(/Fatou|Secrète|221700000000|first_name|last_name|contact_value|"contact"/);
    expect((await api().get(`${API}/reviews/responses/${id}`).set(sAuth(supB))).status).toBe(404);
    expect((await api().get(`${API}/reviews/responses/${id}`).set(sAuth(admin))).status).toBe(200);
    expect((await api().get(`${API}/reviews/responses/${NIL_UUID}`).set(sAuth(admin))).status).toBe(404);
    expect((await api().get(`${API}/reviews/responses/${id}`).set(sAuth(invA))).status).toBe(403);
  });
});

describe('décisions humaines', () => {
  it('valider, signaler, rejeter : motif imposé, historique complet, file mise à jour, audit sans donnée personnelle', async () => {
    const { supA, invA } = await team();
    const id = (await submit(invA, person('Aa', 'Un'))).body.data.id;
    expect((await review(supA, id, { decision: 'rejected' })).body.code).toBe('REASON_REQUIRED');
    expect((await review(supA, id, { decision: 'rejected', reason_code: 'checked' })).status).toBe(400);
    expect((await review(supA, id, { decision: 'flagged', reason_code: 'too_fast' })).status).toBe(400); // motif automatique refusé à un humain
    expect((await review(supA, id, { decision: 'nimporte' })).status).toBe(400);
    expect((await review(supA, id, { decision: 'flagged', reason_code: 'incoherent_answers' })).status).toBe(201);
    expect((await review(supA, id, { decision: 'rejected', reason_code: 'suspected_fabrication' })).status).toBe(201);
    expect((await queue(supA)).body.data.total).toBe(0); // décidé : sort de la file « à contrôler »
    expect((await queue(supA, '?state=reviewed')).body.data.items.map((i: { decision: string }) => i.decision)).toEqual(['rejected']);
    expect((await review(supA, id, { decision: 'valid', reason_code: 'other' })).body.data.reason_code).toBe('checked'); // « valid » : motif implicite
    const d = await api().get(`${API}/reviews/responses/${id}`).set(sAuth(supA));
    expect(d.body.data.history.map((h: { decision: string }) => h.decision)).toEqual(expect.arrayContaining(['flagged', 'rejected', 'valid']));
    expect(d.body.data.decision).toBe('valid');
    const audit = (await sql(`SELECT metadata FROM survey.audit_log WHERE action = 'response.reviewed' AND target_id = $1 ORDER BY id`, [id])).rows;
    expect(audit).toHaveLength(3);
    expect(JSON.stringify(audit)).not.toMatch(/Aa|Un|@/);
  });

  it('un superviseur ne contrôle que son équipe ; un enquêteur ne contrôle rien', async () => {
    const { admin, supA, supB, invA } = await team();
    const id = (await submit(invA, person('Aa', 'Un'))).body.data.id;
    expect((await review(supB, id, { decision: 'valid' })).status).toBe(404);
    expect((await review(invA, id, { decision: 'valid' })).status).toBe(403);
    expect((await review(supA, id, { decision: 'valid' })).status).toBe(201);
    expect((await review(admin, id, { decision: 'flagged', reason_code: 'other' })).status).toBe(201);
    expect((await api().post(`${API}/reviews/responses/${id}`).send({ decision: 'valid' })).status).toBe(401);
  });

  it('un entretien REJETÉ ne compte plus (avancement, détail de campagne, totaux de l\'enquêteur) ; rétabli, il recompte', async () => {
    const { admin, supA, invA } = await team();
    await sql(`UPDATE survey.campaigns SET target_interviews = 10 WHERE id = $1`, [campaignId]);
    const ids: string[] = [];
    for (const n of ['Aa', 'Bb', 'Cc']) ids.push((await submit(invA, person(n, 'Nom' + n))).body.data.id);
    const progress = async () => (await api().get(`${API}/campaigns/${campaignId}/progress`).set(sAuth(admin))).body.data.interviews as number;
    const detail = async () => (await api().get(`${API}/campaigns/${campaignId}`).set(sAuth(admin))).body.data.interviews as number;
    const mine = async () => (await api().get(`${API}/responses`).set(sAuth(invA))).body;
    expect([await progress(), await detail(), (await mine()).meta.total]).toEqual([3, 3, 3]);
    await review(supA, ids[0], { decision: 'rejected', reason_code: 'suspected_fabrication' });
    expect([await progress(), await detail(), (await mine()).meta.total]).toEqual([2, 2, 2]);
    const list = (await mine()).data as Array<{ id: string; review_rejected: boolean }>;
    expect(list.find((x) => x.id === ids[0])!.review_rejected).toBe(true);
    expect(list.filter((x) => x.review_rejected)).toHaveLength(1);
    await review(supA, ids[0], { decision: 'valid' }); // la dernière décision humaine l'emporte
    expect([await progress(), await detail(), (await mine()).meta.total]).toEqual([3, 3, 3]);
    // Un signalement (même humain) ne retire rien du décompte.
    await review(supA, ids[1], { decision: 'flagged', reason_code: 'consent_doubt' });
    expect(await progress()).toBe(3);
  });

  it('indicateurs de qualité par enquêteur : périmètre d\'équipe, compteurs et durée moyenne', async () => {
    const { admin, supA, supB, invA, invB } = await team();
    const a1 = (await submit(invA, person('Aa', 'Un', { started_at: startedAgo(300) }))).body.data.id;
    await submit(invA, person('Bb', 'Deux', { started_at: startedAgo(5) }));
    await submit(invB, person('Cc', 'Trois'));
    await review(supA, a1, { decision: 'rejected', reason_code: 'other' });
    const s = (await api().get(`${API}/reviews/quality`).set(sAuth(supA))).body.data;
    expect(s.scope).toBe('team');
    expect(s.investigators).toHaveLength(1);
    expect(s.investigators[0]).toMatchObject({ investigator_id: invA.id, interviews: 2, retained: 1, rejected: 1, to_review: 1, auto_flagged: 1 });
    expect(s.investigators[0].avg_duration_seconds).toBeGreaterThan(100);
    const all = (await api().get(`${API}/reviews/quality`).set(sAuth(admin))).body.data;
    expect(all.scope).toBe('all');
    expect(all.investigators).toHaveLength(2);
    expect((await api().get(`${API}/reviews/quality`).set(sAuth(supB))).body.data.investigators).toHaveLength(1);
    expect((await api().get(`${API}/reviews/quality`).set(sAuth(invA))).status).toBe(403);
  });
});

describe('ajout seul et intégrité (base de données)', () => {
  it('aucune revue ne se modifie ; l\'application ne peut ni modifier ni supprimer ; les règles tiennent même en SQL direct', async () => {
    const { supA, invA } = await team();
    const id = (await submit(invA, person('Aa', 'Un', { started_at: startedAgo(5) }))).body.data.id;
    await review(supA, id, { decision: 'valid' });
    await expect(sql(`UPDATE survey.response_reviews SET decision = 'valid' WHERE response_id = $1`, [id])).rejects.toThrow(/append-only/);
    const { getSurveyPool } = await import('../../src/survey/db');
    await expect(getSurveyPool().query(`DELETE FROM survey.response_reviews WHERE response_id = $1`, [id])).rejects.toMatchObject({ code: '42501' });
    await expect(getSurveyPool().query(`UPDATE survey.response_reviews SET decision = 'valid' WHERE response_id = $1`, [id])).rejects.toMatchObject({ code: '42501' });
    // Une revue automatique ne peut que signaler.
    await expect(sql(`INSERT INTO survey.response_reviews (response_id, reviewer_id, decision, reason_code) VALUES ($1, NULL, 'rejected', 'too_fast')`, [id])).rejects.toMatchObject({ code: '23514' });
    // Un enquêteur ne peut pas être relecteur.
    await expect(sql(`INSERT INTO survey.response_reviews (response_id, reviewer_id, decision, reason_code) VALUES ($1, $2, 'valid', 'checked')`, [id, invA.id])).rejects.toThrow(/only a supervisor or an administrator/);
    // Motifs automatiques et humains ne se mélangent pas ; motif hors liste refusé.
    await expect(sql(`INSERT INTO survey.response_reviews (response_id, reviewer_id, decision, reason_code) VALUES ($1, $2, 'rejected', 'too_fast')`, [id, supA.id])).rejects.toMatchObject({ code: '23514' });
    await expect(sql(`INSERT INTO survey.response_reviews (response_id, reviewer_id, decision, reason_code) VALUES ($1, $2, 'rejected', 'texte libre')`, [id, supA.id])).rejects.toMatchObject({ code: '23514' });
    // Les réponses elles-mêmes n'ont pas bougé.
    expect((await sql(`SELECT status FROM survey.responses WHERE id = $1`, [id])).rows[0].status).toBe('submitted');
  });
});
