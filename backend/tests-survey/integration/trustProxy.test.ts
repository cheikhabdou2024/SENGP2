import request from 'supertest';
import { createSurveyApp } from '../../src/survey/app';
import { hmacKey } from '../../src/survey/rateLimit/keys';
import { adminPool, closeAll, resetData, resetSurveyDatabase, SURVEY_SECRET } from './harness';

/** Adresse cliente vue par le limiteur selon SURVEY_TRUST_PROXY_HOPS : un en-tête X-Forwarded-For falsifié ne doit pas choisir le compartiment. */
beforeAll(resetSurveyDatabase);
beforeEach(resetData);
afterAll(closeAll);

const login = (app: ReturnType<typeof createSurveyApp>, xff?: string) =>
  request(app).post('/api/v1/survey/auth/login').set(xff ? { 'X-Forwarded-For': xff } : {}).send({ email: 'x@survey.test', password: 'faux' });

const countFor = async (ip: string) =>
  (await adminPool().query(`SELECT count(*)::int n FROM survey.rate_events WHERE bucket = 'login_ip_total' AND key_hash = $1`, [hmacKey(SURVEY_SECRET, 'ip', ip)])).rows[0].n as number;

describe('trust proxy', () => {
  it('0 saut : l\'adresse est celle de la socket ; X-Forwarded-For falsifié est ignoré', async () => {
    const app = createSurveyApp({ NODE_ENV: 'test', SURVEY_TRUST_PROXY_HOPS: '0' } as NodeJS.ProcessEnv);
    await login(app, '203.0.113.7');
    await login(app, '203.0.113.8');
    expect(await countFor('127.0.0.1')).toBe(2);
    expect(await countFor('203.0.113.7')).toBe(0);
  });

  it('1 saut : la dernière entrée ajoutée par le proxy fait foi ; les entrées de tête, falsifiables par le client, sont ignorées', async () => {
    const app = createSurveyApp({ NODE_ENV: 'test', SURVEY_TRUST_PROXY_HOPS: '1' } as NodeJS.ProcessEnv);
    await login(app, '203.0.113.7, 198.51.100.23'); // « 203.0.113.7 » falsifié par le client
    await login(app, '1.2.3.4, 198.51.100.23');
    await login(app, '198.51.100.24');
    expect(await countFor('198.51.100.23')).toBe(2);
    expect(await countFor('198.51.100.24')).toBe(1);
    expect(await countFor('203.0.113.7')).toBe(0);
    expect(await countFor('1.2.3.4')).toBe(0);
  });

  it('une valeur falsifiée ne permet pas de contourner la limite par adresse : 5 échecs d\'un même compte restent comptés quel que soit l\'en-tête de tête', async () => {
    const app = createSurveyApp({ NODE_ENV: 'test', SURVEY_TRUST_PROXY_HOPS: '1' } as NodeJS.ProcessEnv);
    for (let i = 0; i < 5; i++) expect((await login(app, `10.0.0.${i}, 198.51.100.50`)).status).toBe(401);
    expect((await login(app, '10.9.9.9, 198.51.100.50')).status).toBe(429);
  }, 60000);
});
