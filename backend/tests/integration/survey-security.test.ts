import jwt from 'jsonwebtoken';
import pool from '../../src/config/database';
import { closeSurveyPool, getSurveyPool } from '../../src/survey/db';
import { checkIsolation, runSurveyMigrations } from '../../src/survey/migrate';
import { createAccount } from '../../src/survey/accounts.service';
import { SURVEY_AUDIENCE, SURVEY_ISSUER } from '../../src/survey/config';
import { SurveyRole } from '../../src/survey/permissions';
import { api, auth, closeDatabase, createAdmin, registerUser, resetData, setupDatabase } from './helpers';

const APP_PASSWORD = 'survey-app-test-pw-9f2c';
const PW = 'Survey-Passw0rd!';
let surveyUrl = '';
let counter = 0;

beforeAll(async () => {
  await setupDatabase();
  const adminUrl = process.env.TEST_DATABASE_URL as string;
  // Base de test jetable : on repart d'un schéma survey neuf.
  await pool.query('DROP SCHEMA IF EXISTS survey CASCADE');
  await runSurveyMigrations({ adminUrl, appPassword: APP_PASSWORD });
  const u = new URL(adminUrl);
  u.username = 'survey_app';
  u.password = APP_PASSWORD;
  surveyUrl = u.toString();
  process.env.SURVEY_DATABASE_URL = surveyUrl;
});

beforeEach(async () => {
  await resetData();
  await pool.query('TRUNCATE survey.accounts, survey.responses, survey.audit_log RESTART IDENTITY CASCADE');
  process.env.SURVEY_DATABASE_URL = surveyUrl;
  process.env.SURVEY_JWT_SECRET = 'survey-integration-test-secret-0123456789';
});

afterAll(async () => {
  await closeSurveyPool();
  await closeDatabase();
});

interface SurveyLogin { id: string; token: string; email: string }

async function mk(role: SurveyRole, opts: { supervisor_id?: string; mustChange?: boolean } = {}): Promise<SurveyLogin> {
  counter += 1;
  const email = `${role}${counter}@survey.test`;
  const a = await createAccount(
    { email, full_name: `Test ${role}`, role, password: PW, supervisor_id: opts.supervisor_id },
    null
  );
  if (!opts.mustChange) await pool.query('UPDATE survey.accounts SET must_change_password = FALSE WHERE id = $1', [a.id]);
  const res = await api().post('/api/v1/survey/auth/login').send({ email, password: PW });
  if (res.status !== 200) throw new Error(`login ${role} failed (${res.status})`);
  return { id: a.id, token: res.body.data.token, email };
}
const sAuth = (u: { token: string }) => ({ Authorization: `Bearer ${u.token}` });
const consent = (extra: object = {}) => ({ consent_given: true, consent_text_version: 'v1', ...extra });

describe('module Enquête : activation', () => {
  it('répond 503 tant qu\'il n\'est pas configuré, sans toucher l\'API principale', async () => {
    delete process.env.SURVEY_DATABASE_URL;
    expect((await api().get('/api/v1/survey/auth/me')).status).toBe(503);
    expect((await api().get('/api/v1/survey/health')).status).toBe(503);
    expect((await api().get('/health')).status).toBe(200);
  });

  it('se désactive si le secret est identique à JWT_SECRET (jetons non isolés)', async () => {
    const same = 'shared-secret-that-is-long-enough-0123456789';
    const saved = process.env.JWT_SECRET;
    process.env.JWT_SECRET = same;
    process.env.SURVEY_JWT_SECRET = same;
    try {
      expect((await api().get('/api/v1/survey/health')).status).toBe(503);
    } finally {
      process.env.JWT_SECRET = saved;
    }
  });

  it('se désactive si le secret est trop court', async () => {
    process.env.SURVEY_JWT_SECRET = 'short';
    expect((await api().get('/api/v1/survey/health')).status).toBe(503);
  });

  it('configuré, il répond', async () => {
    const r = await api().get('/api/v1/survey/health');
    expect(r.status).toBe(200);
    expect((await api().get('/api/v1/survey/ready')).body.database).toBe('up');
  });
});

describe('authentification des comptes Enquête', () => {
  it('connecte avec le bon mot de passe, refuse les autres avec un message unique', async () => {
    const inv = await mk('investigator');
    const bad = await api().post('/api/v1/survey/auth/login').send({ email: inv.email, password: 'wrong-password-123' });
    const unknown = await api().post('/api/v1/survey/auth/login').send({ email: 'nobody@survey.test', password: 'wrong-password-123' });
    expect(bad.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(bad.body.message).toBe(unknown.body.message);
    const me = await api().get('/api/v1/survey/auth/me').set(sAuth(inv));
    expect(me.status).toBe(200);
    expect(me.body.data.account.role).toBe('investigator');
    expect(JSON.stringify(me.body)).not.toMatch(/password_hash|token_version/);
  });

  it('verrouille le compte après 5 échecs, même avec le bon mot de passe', async () => {
    const inv = await mk('investigator');
    for (let i = 0; i < 5; i++) await api().post('/api/v1/survey/auth/login').send({ email: inv.email, password: 'wrong-password-123' });
    const locked = await api().post('/api/v1/survey/auth/login').send({ email: inv.email, password: PW });
    expect(locked.status).toBe(429);
  });

  it('exige le changement du mot de passe provisoire avant tout autre usage', async () => {
    const inv = await mk('investigator', { mustChange: true });
    const blocked = await api().get('/api/v1/survey/responses').set(sAuth(inv));
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('PASSWORD_CHANGE_REQUIRED');
    const changed = await api().post('/api/v1/survey/auth/change-password').set(sAuth(inv))
      .send({ current_password: PW, new_password: 'Another-Passw0rd!' });
    expect(changed.status).toBe(200);
    // L'ancien jeton est révoqué, le nouveau fonctionne.
    expect((await api().get('/api/v1/survey/responses').set(sAuth(inv))).status).toBe(401);
    expect((await api().get('/api/v1/survey/responses').set({ Authorization: `Bearer ${changed.body.data.token}` })).status).toBe(200);
  });

  it('refuse un mot de passe trop court', async () => {
    const admin = await mk('survey_admin');
    const r = await api().post('/api/v1/survey/accounts').set(sAuth(admin))
      .send({ email: 'x@survey.test', full_name: 'X Y', role: 'investigator', password: 'short' });
    expect(r.status).toBe(400);
  });
});

describe('isolation des jetons : SEN GP et Enquête', () => {
  it('un jeton Enquête n\'ouvre AUCUN point d\'accès de l\'application SEN GP', async () => {
    const admin = await mk('survey_admin');
    for (const path of ['/api/v1/admin/stats', '/api/v1/admin/users', '/api/v1/missions', '/api/v1/users/profile', '/api/v1/wallet/balance', '/api/v1/notifications']) {
      const r = await api().get(path).set(sAuth(admin));
      expect([401, 403, 404]).toContain(r.status);
      expect(r.status).not.toBe(200);
    }
    expect((await api().get('/api/v1/admin/stats').set(sAuth(admin))).status).toBe(401);
  });

  it('un jeton SEN GP (utilisateur ou administrateur) n\'ouvre AUCUN point d\'accès de l\'Enquête', async () => {
    const user = await registerUser('expediteur');
    const gp = await registerUser('gp');
    const sengpAdmin = await createAdmin();
    for (const u of [user, gp, sengpAdmin]) {
      for (const [method, path] of [['get', '/api/v1/survey/auth/me'], ['get', '/api/v1/survey/accounts'], ['get', '/api/v1/survey/responses'], ['post', '/api/v1/survey/responses']] as const) {
        const r = await (api() as any)[method](path).set(auth(u)).send({});
        expect(r.status).toBe(401);
      }
    }
  });

  it('refuse un jeton forgé : mauvaise audience, mauvais secret, sans signature', async () => {
    const inv = await mk('investigator');
    const secret = process.env.SURVEY_JWT_SECRET as string;
    const base = { sub: inv.id, role: 'investigator', tv: 0 };
    const wrongAudience = jwt.sign(base, secret, { audience: 'sengp', issuer: SURVEY_ISSUER });
    const noAudience = jwt.sign(base, secret, { issuer: SURVEY_ISSUER });
    const wrongIssuer = jwt.sign(base, secret, { audience: SURVEY_AUDIENCE, issuer: 'other' });
    const mainSecret = jwt.sign(base, process.env.JWT_SECRET as string, { audience: SURVEY_AUDIENCE, issuer: SURVEY_ISSUER });
    const unsigned = jwt.sign(base, '', { algorithm: 'none', audience: SURVEY_AUDIENCE, issuer: SURVEY_ISSUER } as jwt.SignOptions);
    for (const t of [wrongAudience, noAudience, wrongIssuer, mainSecret, unsigned]) {
      expect((await api().get('/api/v1/survey/auth/me').set({ Authorization: `Bearer ${t}` })).status).toBe(401);
    }
    // Contrôle : le même contenu, bien signé, passe (le test échoue pour la bonne raison).
    const ok = jwt.sign({ ...base, tv: 0 }, secret, { audience: SURVEY_AUDIENCE, issuer: SURVEY_ISSUER });
    expect((await api().get('/api/v1/survey/auth/me').set({ Authorization: `Bearer ${ok}` })).status).toBe(200);
  });

  it('un jeton dont le rôle ne correspond plus au compte est refusé', async () => {
    const inv = await mk('investigator');
    const secret = process.env.SURVEY_JWT_SECRET as string;
    const escalated = jwt.sign({ sub: inv.id, role: 'survey_admin', tv: 0 }, secret, { audience: SURVEY_AUDIENCE, issuer: SURVEY_ISSUER });
    expect((await api().get('/api/v1/survey/accounts').set({ Authorization: `Bearer ${escalated}` })).status).toBe(401);
  });
});

describe('rôles et comptes', () => {
  it('seul survey_admin gère les comptes', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const inv = await mk('investigator');
    const body = { email: 'new@survey.test', full_name: 'New Person', role: 'investigator', password: PW };
    expect((await api().post('/api/v1/survey/accounts').set(sAuth(inv)).send(body)).status).toBe(403);
    expect((await api().post('/api/v1/survey/accounts').set(sAuth(sup)).send(body)).status).toBe(403);
    expect((await api().get('/api/v1/survey/accounts').set(sAuth(inv))).status).toBe(403);
    const created = await api().post('/api/v1/survey/accounts').set(sAuth(admin)).send(body);
    expect(created.status).toBe(201);
    expect(created.body.data.must_change_password).toBe(true);
    expect(JSON.stringify(created.body)).not.toMatch(/password_hash/);
    expect((await api().post('/api/v1/survey/accounts').set(sAuth(admin)).send(body)).status).toBe(409);
  });

  it('un superviseur ne voit que son équipe', async () => {
    const admin = await mk('survey_admin');
    const supA = await mk('supervisor');
    const supB = await mk('supervisor');
    const invA = await mk('investigator', { supervisor_id: supA.id });
    await mk('investigator', { supervisor_id: supB.id });
    const list = await api().get('/api/v1/survey/accounts').set(sAuth(supA));
    expect(list.body.data.map((a: any) => a.id)).toEqual([invA.id]);
    expect((await api().get('/api/v1/survey/accounts').set(sAuth(admin))).body.data.length).toBe(5);
  });

  it('interdit de modifier son propre rôle ou statut ; un administrateur peut en suspendre un autre', async () => {
    const admin = await mk('survey_admin');
    expect((await api().patch(`/api/v1/survey/accounts/${admin.id}`).set(sAuth(admin)).send({ role: 'investigator' })).status).toBe(403);
    expect((await api().patch(`/api/v1/survey/accounts/${admin.id}`).set(sAuth(admin)).send({ status: 'suspended' })).status).toBe(403);
    const other = await mk('survey_admin');
    expect((await api().patch(`/api/v1/survey/accounts/${other.id}`).set(sAuth(admin)).send({ status: 'suspended' })).status).toBe(200);
    // Le dernier administrateur actif est protégé même contre une action indirecte (garde-fou de service).
    const { updateAccount } = await import('../../src/survey/accounts.service');
    await expect(updateAccount(admin.id, { status: 'suspended' }, other.id)).rejects.toMatchObject({ status: 409 });
  });

  it('suspendre un compte coupe ses sessions ouvertes', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    expect((await api().get('/api/v1/survey/responses').set(sAuth(inv))).status).toBe(200);
    expect((await api().patch(`/api/v1/survey/accounts/${inv.id}`).set(sAuth(admin)).send({ status: 'suspended' })).status).toBe(200);
    expect((await api().get('/api/v1/survey/responses').set(sAuth(inv))).status).toBe(401);
    expect((await api().post('/api/v1/survey/auth/login').send({ email: inv.email, password: PW })).status).toBe(403);
  });

  it('les actions sensibles sont inscrites au journal, sans mot de passe', async () => {
    const admin = await mk('survey_admin');
    await api().post('/api/v1/survey/accounts').set(sAuth(admin))
      .send({ email: 'audit@survey.test', full_name: 'Audit Case', role: 'investigator', password: PW });
    await api().post('/api/v1/survey/auth/login').send({ email: admin.email, password: 'wrong-password-123' });
    const rows = (await pool.query('SELECT action, metadata FROM survey.audit_log')).rows;
    const actions = rows.map((r: any) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['auth.login', 'account.created', 'auth.login_failed']));
    expect(JSON.stringify(rows)).not.toContain(PW);
    expect(JSON.stringify(rows)).not.toContain('wrong-password-123');
  });
});

describe('cloisonnement des enregistrements', () => {
  it('un enquêteur ne voit, ne lit ni ne devine l\'enregistrement d\'un autre', async () => {
    const sup = await mk('supervisor');
    const invA = await mk('investigator', { supervisor_id: sup.id });
    const invB = await mk('investigator', { supervisor_id: sup.id });
    const created = await api().post('/api/v1/survey/responses').set(sAuth(invA)).send(consent());
    expect(created.status).toBe(201);
    const id = created.body.data.id;

    const readByB = await api().get(`/api/v1/survey/responses/${id}`).set(sAuth(invB));
    expect(readByB.status).toBe(404);
    const missing = await api().get('/api/v1/survey/responses/00000000-0000-4000-8000-000000000000').set(sAuth(invB));
    expect(missing.status).toBe(404);
    expect(readByB.body.message).toBe(missing.body.message); // aucune fuite d'existence
    expect((await api().get('/api/v1/survey/responses').set(sAuth(invB))).body.data).toEqual([]);

    expect((await api().get(`/api/v1/survey/responses/${id}`).set(sAuth(invA))).status).toBe(200);
    expect((await api().get('/api/v1/survey/responses').set(sAuth(invA))).body.data).toHaveLength(1);
  });

  it('un superviseur voit son équipe seulement ; l\'administrateur voit tout', async () => {
    const admin = await mk('survey_admin');
    const supA = await mk('supervisor');
    const supB = await mk('supervisor');
    const invA = await mk('investigator', { supervisor_id: supA.id });
    const invB = await mk('investigator', { supervisor_id: supB.id });
    const ra = (await api().post('/api/v1/survey/responses').set(sAuth(invA)).send(consent())).body.data.id;
    const rb = (await api().post('/api/v1/survey/responses').set(sAuth(invB)).send(consent())).body.data.id;
    expect((await api().get(`/api/v1/survey/responses/${ra}`).set(sAuth(supA))).status).toBe(200);
    expect((await api().get(`/api/v1/survey/responses/${rb}`).set(sAuth(supA))).status).toBe(404);
    expect((await api().get('/api/v1/survey/responses').set(sAuth(supA))).body.data.map((r: any) => r.id)).toEqual([ra]);
    expect((await api().get('/api/v1/survey/responses').set(sAuth(admin))).body.data).toHaveLength(2);
    // Seuls les enquêteurs créent des réponses.
    expect((await api().post('/api/v1/survey/responses').set(sAuth(supA)).send(consent())).status).toBe(403);
    expect((await api().post('/api/v1/survey/responses').set(sAuth(admin)).send(consent())).status).toBe(403);
  });

  it('exige le consentement explicite et sa version', async () => {
    const inv = await mk('investigator');
    expect((await api().post('/api/v1/survey/responses').set(sAuth(inv)).send({ consent_given: false, consent_text_version: 'v1' })).status).toBe(400);
    expect((await api().post('/api/v1/survey/responses').set(sAuth(inv)).send({ consent_given: true })).status).toBe(400);
    expect((await api().post('/api/v1/survey/responses').set(sAuth(inv)).send({ consent_given: 'true', consent_text_version: 'v1' })).status).toBe(400);
  });

  it('est idempotent sur client_uuid et refuse l\'identifiant d\'un autre enquêteur', async () => {
    const invA = await mk('investigator');
    const invB = await mk('investigator');
    const client_uuid = '11111111-1111-4111-8111-111111111111';
    const first = await api().post('/api/v1/survey/responses').set(sAuth(invA)).send(consent({ client_uuid }));
    const again = await api().post('/api/v1/survey/responses').set(sAuth(invA)).send(consent({ client_uuid }));
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body.data.id).toBe(first.body.data.id);
    expect((await api().post('/api/v1/survey/responses').set(sAuth(invB)).send(consent({ client_uuid }))).status).toBe(409);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM survey.responses')).rows[0].n).toBe(1);
  });
});

describe('permissions de la base : le rôle Enquête ne touche pas aux données SEN GP', () => {
  it('passe toutes les vérifications d\'isolation', async () => {
    await registerUser('expediteur'); // des lignes existent dans public.users
    const results = await checkIsolation(surveyUrl);
    const failed = results.filter((r) => !r.ok);
    expect(failed).toEqual([]);
    expect(results.length).toBeGreaterThanOrEqual(10);
  });

  it('refuse la lecture, l\'écriture et la création dans le schéma public', async () => {
    await registerUser('expediteur');
    const p = getSurveyPool();
    for (const sql of [
      'SELECT * FROM public.users',
      'SELECT * FROM public.missions',
      'SELECT * FROM public.payments',
      'SELECT * FROM public.admin_role',
      'UPDATE public.users SET email = email',
      'DELETE FROM public.trips',
      'CREATE TABLE public.leak (id int)',
      'DROP TABLE public.users',
    ]) {
      await expect(p.query(sql)).rejects.toMatchObject({ code: '42501' });
    }
    // Une requête non qualifiée vise le schéma survey, pas public.
    await expect(p.query('SELECT * FROM users')).rejects.toMatchObject({ code: '42P01' });
  });

  it('le journal d\'audit est en ajout seulement', async () => {
    const p = getSurveyPool();
    await p.query(`INSERT INTO survey.audit_log (action) VALUES ('test.insert')`);
    await expect(p.query(`UPDATE survey.audit_log SET action = 'x'`)).rejects.toMatchObject({ code: '42501' });
    await expect(p.query('DELETE FROM survey.audit_log')).rejects.toMatchObject({ code: '42501' });
    await expect(p.query('TRUNCATE survey.audit_log')).rejects.toMatchObject({ code: '42501' });
  });

  it('les migrations se rejouent sans effet et le schéma public est inchangé', async () => {
    const before = (await pool.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`)).rows[0].n;
    const again = await runSurveyMigrations({ adminUrl: process.env.TEST_DATABASE_URL as string });
    expect(again.applied).toEqual([]);
    expect(again.roleConfigured).toBe(true);
    const after = (await pool.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`)).rows[0].n;
    expect(after).toBe(before);
    const tables = (await pool.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'survey' ORDER BY 1`)).rows.map((r: any) => r.table_name);
    expect(tables).toEqual(expect.arrayContaining(['accounts', 'responses', 'answers', 'respondent_contacts', 'audit_log', 'campaigns', 'questionnaires']));
    // Aucune clé étrangère du schéma survey vers le schéma public.
    const fk = (await pool.query(`
      SELECT count(*)::int AS n FROM information_schema.table_constraints tc
        JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name
       WHERE tc.table_schema = 'survey' AND tc.constraint_type = 'FOREIGN KEY' AND ccu.table_schema = 'public'`)).rows[0].n;
    expect(fk).toBe(0);
  });
});
