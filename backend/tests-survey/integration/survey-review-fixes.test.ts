import { api, closeAll, resetData, resetSurveyDatabase, seed } from './harness';
import { API, mk, restoreAppEnv, sAuth } from './helpers';

let campaignId = '';
beforeAll(resetSurveyDatabase);
beforeEach(async () => { await resetData(); restoreAppEnv(); campaignId = (await seed()).campaignId; });
afterAll(closeAll);

/** Revue de sécurité indépendante du 17 décembre 2026 : un superviseur ne voit pas une campagne où aucun enquêteur de son équipe n'est affecté. */
describe('avancement d\'une campagne : périmètre du superviseur', () => {
  it('404 sans enquêteur de son équipe affecté (même réponse que « inexistante »), 200 avec ; administrateur : toujours', async () => {
    const admin = await mk('survey_admin');
    const outsider = await mk('supervisor');
    const owner = await mk('supervisor');
    await mk('investigator', { supervisor_id: owner.id }); // affecté à la campagne du jeu de données
    const progress = (u: { token: string }, id = campaignId) => api().get(`${API}/campaigns/${id}/progress`).set(sAuth(u));
    expect((await progress(admin)).status).toBe(200);
    expect((await progress(owner)).status).toBe(200);
    const denied = await progress(outsider);
    const missing = await progress(outsider, '00000000-0000-4000-8000-000000000000');
    expect(denied.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(denied.body.message).toBe(missing.body.message);
    expect(JSON.stringify(denied.body)).not.toContain('Campagne');
  });
});
