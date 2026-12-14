import { Writable } from 'stream';
import winston from 'winston';
import pool from '../../src/config/database';
import logger from '../../src/utils/logger';
import { api, closeDatabase, resetData, setupDatabase } from './helpers';

// Les journaux produits par de vrais appels ne doivent contenir ni e-mail, ni mot de passe, ni jeton, ni valeur SQL.
// (Le limiteur d'authentification de `main` autorise 5 appels par 15 min : ce fichier en fait 4.)
const EMAIL = 'journal.sensible@example.com';
const PASSWORD = 'Passw0rd!journal';
const lines: string[] = [];
const transport = new winston.transports.Stream({
  stream: new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  }),
  format: winston.format.json(),
});
const entries = () => lines.map(l => JSON.parse(l));
const text = () => lines.join('');
const flush = () => new Promise(r => setTimeout(r, 50));

let token = '';

beforeAll(async () => {
  await setupDatabase();
  await resetData();
  logger.add(transport);
});

afterAll(async () => {
  logger.remove(transport);
  await closeDatabase();
});

const body = (email: string, password = PASSWORD) => ({
  email,
  phone: '+221770001122',
  password,
  user_type: 'expediteur',
  first_name: 'Journal',
  last_name: 'Test',
});

describe('journaux d\'événements réels', () => {
  it('inscription et connexion : userId et requestId, jamais l\'e-mail ni le mot de passe', async () => {
    const reg = await api().post('/api/v1/auth/register').send(body(EMAIL));
    expect(reg.status).toBe(201);
    token = reg.body.data.token;
    const login = await api().post('/api/v1/auth/login').send({ email: EMAIL, password: PASSWORD });
    expect(login.status).toBe(200);
    await flush();

    const events = entries().filter(e => e.message === 'auth_event');
    const registered = events.find(e => e.action === 'register');
    const loggedIn = events.find(e => e.action === 'login');
    expect(registered).toMatchObject({ status: 'success', userId: reg.body.data.user.id });
    expect(loggedIn).toMatchObject({ status: 'success', userId: reg.body.data.user.id });
    expect(typeof registered.requestId).toBe('string');
    expect(registered.requestId).toBe(reg.headers['x-request-id']);
    expect(text()).not.toMatch(/journal\.sensible|example\.com|Passw0rd/);
  });

  it('inscription en double : l\'erreur est journalisée sans e-mail ni champ de base de données', async () => {
    const dup = await api().post('/api/v1/auth/register').send(body(EMAIL));
    expect(dup.status).toBeGreaterThanOrEqual(400);
    await flush();
    const errors = entries().filter(e => e.level === 'error');
    expect(errors.length).toBeGreaterThan(0);
    for (const e of errors) {
      expect(e).not.toHaveProperty('detail');
      expect(e).not.toHaveProperty('query');
      expect(e).not.toHaveProperty('parameters');
    }
    expect(text()).not.toMatch(/journal\.sensible|example\.com|Passw0rd|password_hash|INSERT INTO/i);
  });

  it('vraie violation d\'unicité PostgreSQL journalisée par logger.error : le detail (qui contient l\'e-mail) est retiré', async () => {
    let pgError: any;
    try {
      await pool.query(
        `INSERT INTO users (email, phone, password_hash, user_type, first_name, last_name) VALUES ($1, '+221770003344', 'x', 'expediteur', 'A', 'B')`,
        [EMAIL]
      );
    } catch (e) {
      pgError = e;
    }
    // Garde-fou du test : PostgreSQL met bien la valeur dans `detail`.
    expect(pgError.code).toBe('23505');
    expect(pgError.detail).toContain(EMAIL);
    lines.length = 0;
    logger.error('Registration error:', pgError);
    await flush();
    const [e] = entries();
    expect(e).toMatchObject({ level: 'error', code: '23505', table: 'users' });
    expect(e).not.toHaveProperty('detail');
    expect(text()).not.toMatch(/journal\.sensible|example\.com/);
  });

  it('mauvais mot de passe : aucun mot de passe ni e-mail dans les journaux', async () => {
    const bad = await api().post('/api/v1/auth/login').send({ email: EMAIL, password: 'Mauvais!Secret1' });
    expect(bad.status).toBe(401);
    await flush();
    expect(text()).not.toMatch(/journal\.sensible|example\.com|Mauvais!Secret1/);
  });

  it('route protégée : le jeton et l\'en-tête Authorization n\'apparaissent jamais', async () => {
    const me = await api().get('/api/v1/users/me').set('Authorization', `Bearer ${token}`);
    expect(me.status).toBe(200);
    await flush();
    expect(text()).not.toContain(token);
    expect(text()).not.toMatch(/authorization|bearer/i);
  });

  it('toutes les lignes capturées sont du JSON valide avec horodatage UTC', () => {
    expect(lines.length).toBeGreaterThan(0);
    for (const e of entries()) expect(e.timestamp).toMatch(/Z$/);
  });
});
