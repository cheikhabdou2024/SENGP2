import { api, adminPool, closeAll, resetData, resetSurveyDatabase } from './harness';
import { checkIsolation } from '../../src/survey/migrate';
import { appUrl } from './harness';

beforeAll(resetSurveyDatabase);
beforeEach(resetData);
afterAll(closeAll);

describe('socle', () => {
  it('health constant, 404 générique', async () => {
    const h = await api().get('/api/v1/survey/health');
    expect(h.status).toBe(200);
    expect(h.body).toEqual({ status: 'ok' });
    expect((await api().get('/health')).status).toBe(404);
  });
  it('isolation', async () => {
    const r = await checkIsolation(appUrl());
    expect(r.filter((x) => !x.ok)).toEqual([]);
    expect(r.length).toBeGreaterThan(20);
    expect((await adminPool().query('SELECT count(*)::int n FROM survey.schema_migrations')).rows[0].n).toBe(17);
  });
});
