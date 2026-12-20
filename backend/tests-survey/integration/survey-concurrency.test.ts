import { api, closeAll, resetData, resetSurveyDatabase, seed } from './harness';
import { API, interviewBody, mk, restoreAppEnv, sAuth } from './helpers';

let questionnaireId = '';
beforeAll(resetSurveyDatabase);
beforeEach(async () => {
  await resetData();
  restoreAppEnv();
  process.env.SURVEY_ODD_HOURS_CHECK = 'off';
  questionnaireId = (await seed()).questionnaireId;
});
afterAll(async () => { delete process.env.SURVEY_ODD_HOURS_CHECK; await closeAll(); });

/**
 * Régression (phase 7, mesurée avec 200 envois simultanés : 195 refus 503) : un entretien ne doit jamais garder sa connexion du pool pendant qu'il en demande
 * une autre (notifications, relecture d'un doublon). Avec plus d'envois simultanés que de connexions (5 par défaut), tous doivent aboutir.
 */
describe('envois simultanés supérieurs à la taille du pool', () => {
  it('tous les entretiens sont enregistrés (aucun refus 503)', async () => {
    const users = [];
    for (let i = 0; i < 16; i++) users.push(await mk('investigator'));
    const res = await Promise.all(users.map((u, i) => api().post(`${API}/responses`).set(sAuth(u)).send(interviewBody(questionnaireId, {
      respondent: { first_name: `Prenom${i}`, last_name: `Nom${i}` }, started_at: new Date(Date.now() - 300_000).toISOString(),
    }))));
    expect(res.map((r) => r.status)).toEqual(users.map(() => 201));
  });

  it('un renvoi identique (même client_uuid) pendant la rafale reste idempotent', async () => {
    const u = await mk('investigator');
    const body = interviewBody(questionnaireId, { started_at: new Date(Date.now() - 300_000).toISOString() });
    const res = await Promise.all(Array.from({ length: 8 }, () => api().post(`${API}/responses`).set(sAuth(u)).send(body)));
    expect(res.every((r) => r.status === 200 || r.status === 201)).toBe(true);
    expect(new Set(res.map((r) => r.body.data.id)).size).toBe(1);
  });
});
