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

  it('génère TOUJOURS le requestId côté serveur : un X-Request-Id client (téléphone, e-mail, valeur douteuse) est ignoré et jamais journalisé', async () => {
    const { app, entries, raw } = setup();
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    for (const hostile of ['221770001122', '+221770001122', 'awa.diop@example.com', 'corr-12345678', 'bad id; <script>']) {
      const res = await request(app).get('/boom').set('X-Request-Id', hostile);
      expect(res.headers['x-request-id']).toMatch(uuid);
      expect(res.headers['x-request-id']).not.toBe(hostile);
    }
    const e = await entries();
    expect(e).toHaveLength(5);
    for (const entry of e) expect(entry.requestId).toMatch(uuid);
    expect(raw()).not.toMatch(/221770001122|awa\.diop|example\.com|corr-12345678|<script>/);
  });
});

describe('routeLabel / sanitizePath', () => {
  it('conserve seulement les segments « mots » (minuscules, 24 caractères au plus) ; tout le reste devient :param, sans query', () => {
    expect(sanitizePath('/t/abcDEF0123456789abcdef?x=1')).toBe('/t/:param');
    expect(sanitizePath('/api/v1/missions/3f2c1a9e-1b2c-4d5e-8f90-123456789abc')).toBe('/api/v1/missions/:param');
    expect(sanitizePath('/api/v1/missions/42')).toBe('/api/v1/missions/:param');
    expect(sanitizePath('/api/v1/auth/login')).toBe('/api/v1/auth/login');
    expect(sanitizePath('/api/v1/auth/verify-email')).toBe('/api/v1/auth/verify-email');
  });

  it('masque aussi les jetons courts (12 caractères alphanumériques), les majuscules, les téléphones et les e-mails dans le chemin', () => {
    for (const secret of ['a8Xk29PqLm3z', 'TOKEN', 'x7', '221770001122', 'awa.diop@example.com', '%2B221770001122', 'MISSION-2026-0001']) {
      const out = sanitizePath(`/api/v1/public/${secret}`);
      expect(out).toBe('/api/v1/public/:param');
    }
  });

  it('borne le nombre de segments et la longueur d\'un segment', () => {
    expect(sanitizePath('/a/b/c/d/e/f/g/h/i/j')).toBe('/a/b/c/d/e/f/g/h/...');
    expect(sanitizePath(`/api/${'a'.repeat(30)}`)).toBe('/api/:param');
    expect(sanitizePath('/')).toBe('/');
    expect(sanitizePath('')).toBe('/');
  });

  it('route reconnue : le modèle est conservé et le baseUrl concret d\'un montage dynamique est assaini', () => {
    const req = (baseUrl: string, path: string) => ({ route: { path }, baseUrl, originalUrl: baseUrl + '/x' } as any);
    expect(routeLabel(req('/api/v1/auth', '/login'))).toBe('/api/v1/auth/login');
    expect(routeLabel(req('', '/health'))).toBe('/health');
    expect(routeLabel(req('/api/v1/missions', '/:id'))).toBe('/api/v1/missions/:id');
    // routeur monté sous un chemin dynamique : req.baseUrl porte la valeur réelle
    expect(routeLabel(req('/users/awa.diop@example.com', '/profile'))).toBe('/users/:param/profile');
    expect(routeLabel(req('/api/v1/users/3f2c1a9e-1b2c-4d5e-8f90-123456789abc/orders', '/:orderId'))).toBe('/api/v1/users/:param/orders/:orderId');
    expect(routeLabel(req('/t/a8Xk29PqLm3z', '/detail'))).toBe('/t/:param/detail');
  });

  it('limite connue : un segment tout en minuscules (reset-token, secret_code) est conservé dans un chemin NON résolu', () => {
    expect(sanitizePath('/api/reset-token')).toBe('/api/reset-token');
    expect(sanitizePath('/api/secret_code')).toBe('/api/secret_code');
    // dès qu'il contient un chiffre ou une majuscule, il est masqué
    expect(sanitizePath('/api/reset-token2')).toBe('/api/:param');
    expect(sanitizePath('/api/Secret_code')).toBe('/api/:param');
  });

  it('utilise le chemin assaini quand aucune route ne correspond', () => {
    expect(routeLabel({ path: '/ABCDEFGHIJKLMNOPQRSTUV', originalUrl: '/api/v1/missions/ABCDEFGHIJKLMNOPQRSTUV?token=SECRET', baseUrl: '/api/v1/missions' } as any)).toBe('/api/v1/missions/:param');
    expect(routeLabel({ path: '/a8Xk29PqLm3z', originalUrl: '/q/a8Xk29PqLm3z?x=1', baseUrl: '' } as any)).toBe('/q/:param');
  });
});
