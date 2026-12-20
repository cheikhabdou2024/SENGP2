import request from 'supertest';
import { createSurveyApp, resolveTrustProxyHops } from '../../src/survey/app';
import { SURVEY_ALLOWED_ORIGIN } from '../../src/survey/cors';
import { THRESHOLDS } from '../../src/survey/rateLimit/config';
import { surveyConfig } from '../../src/survey/config';
import { setLogSink } from '../../src/survey/log';

/** Comportements HTTP qui ne demandent PAS de base de données (service non configuré : routes métier en 503 générique). */
beforeAll(() => {
  delete process.env.SURVEY_DATABASE_URL;
  delete process.env.SURVEY_JWT_SECRET;
  setLogSink(() => undefined);
});

const app = () => request(createSurveyApp({ NODE_ENV: 'test' } as NodeJS.ProcessEnv));
const P = '/api/v1/survey';

describe('santé et routes inconnues', () => {
  it('/health : réponse constante, sans détail, sans base, même non configuré', async () => {
    const r = await app().get(`${P}/health`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'ok' });
    expect(r.headers['x-powered-by']).toBeUndefined();
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('une route métier non configurée répond 503 générique, sans détail de configuration', async () => {
    const r = await app().get(`${P}/campaigns`);
    expect(r.status).toBe(503);
    expect(JSON.stringify(r.body)).not.toMatch(/SURVEY_|secret|DATABASE/i);
  });

  it.each(['/', '/health', '/api/v1/health', '/api/v1/auth/login', `${P}/unknown`, `${P}/_proxy-diagnostic`, '/api/v1/missions'])(
    '%s : 404 générique',
    async (p) => {
      const r = await app().get(p);
      expect(r.status).toBe(404);
      expect(r.body).toEqual({ success: false, error: 'Not found', message: 'Not found' });
    }
  );

  it('les routes supprimées répondent 404 (sans configuration, elles ne sont de toute façon pas câblées)', async () => {
    expect((await app().delete(`${P}/campaigns/x`)).status).toBe(404);
    expect((await app().post(`${P}/accounts`).send({})).status).toBe(404);
  });
});

describe('corps de requête', () => {
  it('JSON invalide : 400 générique', async () => {
    const r = await app().post(`${P}/auth/login`).set('Content-Type', 'application/json').send('{"a":');
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('Invalid JSON body');
  });
  it('corps supérieur à 100 Ko : 413', async () => {
    const r = await app().post(`${P}/auth/login`).set('Content-Type', 'application/json').send(JSON.stringify({ email: 'a@b.sn', password: 'x'.repeat(120 * 1024) }));
    expect(r.status).toBe(413);
  });
});

describe('CORS : une seule origine', () => {
  it('autorise uniquement https://campagne.sengp.co, sans credentials, avec les méthodes et en-têtes prévus', async () => {
    const r = await app().options(`${P}/auth/login`).set('Origin', SURVEY_ALLOWED_ORIGIN).set('Access-Control-Request-Method', 'POST').set('Access-Control-Request-Headers', 'authorization,content-type,idempotency-key');
    expect(r.headers['access-control-allow-origin']).toBe(SURVEY_ALLOWED_ORIGIN);
    expect(r.headers['access-control-allow-credentials']).toBeUndefined();
    expect(r.headers['access-control-allow-methods']).toBe('GET,POST,PATCH,PUT,OPTIONS');
    expect(r.headers['access-control-allow-headers']).toBe('Authorization,Content-Type,Idempotency-Key');
    expect(r.headers['access-control-allow-origin']).not.toBe('*');
  });

  it.each([
    'https://sengp.co', 'https://www.sengp.co', 'https://enquete.sengp.co', 'https://sengp.vercel.app', 'https://campagne.sengp.co.evil.example',
    'http://campagne.sengp.co', 'http://localhost:3000', 'https://localhost', 'capacitor://localhost', 'null', '*',
  ])('refuse l\'origine %s (aucun en-tête CORS)', async (origin) => {
    const r = await app().get(`${P}/health`).set('Origin', origin);
    expect(r.status).toBe(200);
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('sans en-tête Origin la requête passe (CORS n\'est pas une authentification)', async () => {
    const r = await app().get(`${P}/health`);
    expect(r.status).toBe(200);
  });
});

describe('configuration', () => {
  it('seuils initiaux exacts, centralisés', () => {
    expect(THRESHOLDS).toEqual({
      loginPairFailure: { limit: 5, alert: 4 },
      loginAccountFailure: { limit: 50, alert: 40 },
      loginIpFailure: { limit: 150, alert: 75 },
      loginIpTotal: { limit: 300, alert: 150 },
      read: { limit: 600 },
      write: { limit: 120 },
    });
  });

  it('trust proxy : obligatoire en production, 0 à 3', () => {
    expect(() => resolveTrustProxyHops({ NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toThrow(/must be set/);
    expect(resolveTrustProxyHops({ NODE_ENV: 'production', SURVEY_TRUST_PROXY_HOPS: '1' } as NodeJS.ProcessEnv)).toBe(1);
    expect(resolveTrustProxyHops({ NODE_ENV: 'test' } as NodeJS.ProcessEnv)).toBe(0);
    for (const bad of ['4', '-1', 'abc', '1.5', '10']) {
      expect(() => resolveTrustProxyHops({ SURVEY_TRUST_PROXY_HOPS: bad } as NodeJS.ProcessEnv)).toThrow();
    }
  });

  it('refuse un secret identique à celui de SEN GP ou trop court', () => {
    const base = { SURVEY_DATABASE_URL: 'postgres://u:p@h/d' };
    const s = 'a'.repeat(40);
    expect(surveyConfig({ ...base, SURVEY_JWT_SECRET: s, JWT_SECRET: s } as NodeJS.ProcessEnv).enabled).toBe(false);
    expect(surveyConfig({ ...base, SURVEY_JWT_SECRET: 'short' } as NodeJS.ProcessEnv).enabled).toBe(false);
    expect(surveyConfig({ ...base, SURVEY_JWT_SECRET: s, JWT_SECRET: 'other' } as NodeJS.ProcessEnv).enabled).toBe(true);
    expect(surveyConfig({ ...base, SURVEY_JWT_SECRET: s } as NodeJS.ProcessEnv).expiresIn).toBe('12h');
  });
});
