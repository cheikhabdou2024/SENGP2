import express from 'express';
import request from 'supertest';
import { Writable } from 'stream';
import winston from 'winston';
import { accessLog } from '../src/middlewares/accessLog.middleware';
import { requestContext } from '../src/middlewares/requestContext.middleware';
import { buildLogger } from '../src/utils/logger';
import { routeLabel, sanitizePath } from '../src/utils/routeLabel';

function setup() {
  const lines: string[] = [];
  const transport = new winston.transports.Stream({
    stream: new Writable({
      write(chunk, _e, cb) {
        lines.push(chunk.toString());
        cb();
      },
    }),
    format: winston.format.json(),
  });
  const logger = buildLogger({ production: true, logToFile: false, consoleTransports: [transport] });
  const app = express();
  app.use(requestContext);
  app.use(accessLog(logger));
  const r = express.Router();
  r.get('/track/:token', (_req, res) => res.json({ ok: true }));
  app.use('/api/v1/public', r);
  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.get('/health-down', (_req, res) => res.status(503).json({ ok: false }));
  app.get('/boom', (_req, res) => res.status(500).json({ ok: false }));
  const entries = async () => {
    await new Promise(r2 => setTimeout(r2, 50));
    return lines.map(l => JSON.parse(l));
  };
  return { app, entries, raw: () => lines.join('') };
}

describe('journal d\'accès', () => {
  it('journalise méthode, route modèle, statut, durée et requestId, sans query, jeton, IP, user-agent ni référent', async () => {
    const { app, entries, raw } = setup();
    const res = await request(app)
      .get('/api/v1/public/track/tkn_SECRET_0123456789abcdef?token=secret-query&email=awa.diop@example.com')
      .set('Authorization', 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln')
      .set('Cookie', 'sid=abc')
      .set('Referer', 'https://autre.example/?token=zzz')
      .set('User-Agent', 'UA-SECRET-1.0');
    expect(res.status).toBe(200);
    const [e] = await entries();
    expect(e).toMatchObject({ level: 'info', message: 'http_request', method: 'GET', route: '/api/v1/public/track/:token', status: 200 });
    expect(typeof e.durationMs).toBe('number');
    expect(e.requestId).toBe(res.headers['x-request-id']);
    const text = raw();
    expect(text).not.toMatch(/tkn_SECRET|secret-query|awa\.diop|eyJ|sid=abc|autre\.example|UA-SECRET|127\.0\.0\.1|::1/);
    expect(e).not.toHaveProperty('ip');
  });

  it('ne journalise pas /health réussi, mais journalise ses échecs (niveaux : 4xx warn, 5xx error)', async () => {
    const { app, entries } = setup();
    await request(app).get('/health');
    await request(app).get('/boom');
    await request(app).get('/introuvable');
    const e = await entries();
    expect(e.map(x => x.route)).not.toContain('/health');
    expect(e.find(x => x.route === '/boom')).toMatchObject({ level: 'error', status: 500 });
    expect(e.find(x => x.status === 404)).toMatchObject({ level: 'warn', method: 'GET' });
  });

  it('reprend un X-Request-Id valide et en génère un sinon (valeur douteuse rejetée)', async () => {
    const { app } = setup();
    const ok = await request(app).get('/health').set('X-Request-Id', 'corr-12345678');
    expect(ok.headers['x-request-id']).toBe('corr-12345678');
    const bad = await request(app).get('/health').set('X-Request-Id', 'bad id; <script>');
    expect(bad.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('routeLabel / sanitizePath', () => {
  it('remplace les segments qui ressemblent à des identifiants ou des jetons, sans query', () => {
    expect(sanitizePath('/t/abcDEF0123456789abcdef?x=1')).toBe('/t/:param');
    expect(sanitizePath('/api/v1/missions/3f2c1a9e-1b2c-4d5e-8f90-123456789abc')).toBe('/api/v1/missions/:param');
    expect(sanitizePath('/api/v1/missions/42')).toBe('/api/v1/missions/:param');
    expect(sanitizePath('/api/v1/auth/login')).toBe('/api/v1/auth/login');
  });

  it('utilise le chemin assaini quand aucune route ne correspond', () => {
    expect(routeLabel({ path: '/ABCDEFGHIJKLMNOPQRSTUV', originalUrl: '/api/v1/missions/ABCDEFGHIJKLMNOPQRSTUV?token=SECRET', baseUrl: '/api/v1/missions' } as any)).toBe('/api/v1/missions/:param');
  });
});
