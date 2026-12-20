import jwt from 'jsonwebtoken';
import { updateAccount } from '../../src/survey/accounts.service';
import { closeSurveyPool, getSurveyPool } from '../../src/survey/db';
import { SURVEY_AUDIENCE, SURVEY_ISSUER } from '../../src/survey/config';
import { checkIsolation, runSurveyMigrations } from '../../src/survey/migrate';
import { api, appUrl, closeAll, migratorUrl, resetData, resetSurveyDatabase, seed, SURVEY_SECRET } from './harness';
import { API, interviewBody, mk, NIL_UUID, PW, restoreAppEnv, sAuth, sql } from './helpers';

let questionnaireId = '';

beforeAll(resetSurveyDatabase);
beforeEach(async () => {
  await resetData();
  restoreAppEnv();
  questionnaireId = (await seed()).questionnaireId;
});
afterEach(restoreAppEnv);
afterAll(closeAll);

const login = (email: string, password: string) => api().post(`${API}/auth/login`).send({ email, password });
const GENERIC_503 = { success: false, error: 'Service temporarily unavailable', message: 'Service temporarily unavailable' };

describe('service Survey : activation et configuration', () => {
  it('sans configuration de base : routes métier 503 générique, health toujours 200 constant, racine 404', async () => {
    delete process.env.SURVEY_DATABASE_URL;
    const me = await api().get(`${API}/auth/me`);
    expect(me.status).toBe(503);
    expect(me.body).toEqual(GENERIC_503);
    expect((await api().post(`${API}/auth/login`).send({ email: 'a@b.c', password: 'x' })).status).toBe(503);
    const h = await api().get(`${API}/health`);
    expect(h.status).toBe(200);
    expect(h.body).toEqual({ status: 'ok' });
    expect((await api().get(`${API}/ready`)).status).toBe(503);
    expect((await api().get('/health')).status).toBe(404);
  });

  it('se désactive si le secret est identique à JWT_SECRET (jetons non isolés) : 503 sur les routes métier, health constant', async () => {
    const same = 'shared-secret-that-is-long-enough-0123456789';
    const saved = process.env.JWT_SECRET;
    process.env.JWT_SECRET = same;
    process.env.SURVEY_JWT_SECRET = same;
    try {
      expect((await api().get(`${API}/auth/me`)).status).toBe(503);
      expect((await api().get(`${API}/auth/me`)).body).toEqual(GENERIC_503);
      expect((await api().get(`${API}/health`)).body).toEqual({ status: 'ok' });
      expect((await api().get(`${API}/health`)).status).toBe(200);
    } finally {
      process.env.JWT_SECRET = saved;
    }
  });

  it('se désactive si le secret est trop court ou absent', async () => {
    process.env.SURVEY_JWT_SECRET = 'short';
    expect((await api().get(`${API}/auth/me`)).status).toBe(503);
    expect((await api().get(`${API}/health`)).status).toBe(200);
    delete process.env.SURVEY_JWT_SECRET;
    expect((await api().get(`${API}/auth/me`)).status).toBe(503);
    expect((await api().get(`${API}/health`)).status).toBe(200);
  });

  it('configuré : health et ready répondent sans détail ; les routes inconnues répondent 404', async () => {
    const r = await api().get(`${API}/health`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'ok' });
    const ready = await api().get(`${API}/ready`);
    expect(ready.status).toBe(200);
    expect(ready.body).toEqual({ status: 'ready' });
    for (const p of ['/', '/api/v1/survey/nothing', '/api/v1/health', '/api/v1/auth/login', '/api/v1/admin/stats']) {
      const x = await api().get(p);
      expect(x.status).toBe(404);
      expect(x.body).toEqual({ success: false, error: 'Not found', message: 'Not found' });
    }
  });

  it('une panne de la base ne donne jamais un accès : un jeton valide donne 503 générique, ready 503 sans détail', async () => {
    const inv = await mk('investigator');
    // Le pool applicatif ne peut plus se connecter (rôle inconnu) : le jeton est valide, la lecture du compte échoue.
    await closeSurveyPool();
    process.env.SURVEY_DATABASE_URL = appUrl().replace('survey_app', 'survey_nobody');
    try {
      const r = await api().get(`${API}/auth/me`).set(sAuth(inv));
      expect(r.status).toBe(503);
      expect(r.body).toEqual(GENERIC_503);
      const ready = await api().get(`${API}/ready`);
      expect(ready.status).toBe(503);
      expect(ready.body).toEqual({ status: 'unavailable' });
      expect((await api().get(`${API}/health`)).status).toBe(200);
    } finally {
      await closeSurveyPool();
      restoreAppEnv();
    }
    expect((await api().get(`${API}/auth/me`).set(sAuth(inv))).status).toBe(200);
  });
});

describe('CORS : une seule origine', () => {
  it('autorise uniquement https://campagne.sengp.co (sans credentials) et laisse passer les requêtes sans origine', async () => {
    const ok = await api().get(`${API}/health`).set('Origin', 'https://campagne.sengp.co');
    expect(ok.headers['access-control-allow-origin']).toBe('https://campagne.sengp.co');
    expect(ok.headers['access-control-allow-credentials']).toBeUndefined();
    for (const o of ['https://sengp.co', 'https://www.sengp.co', 'https://enquete.sengp.co', 'https://x.vercel.app', 'http://localhost:3000', 'null', 'https://campagne.sengp.co.evil.com']) {
      const r = await api().get(`${API}/health`).set('Origin', o);
      expect(r.status).toBe(200);
      expect(r.headers['access-control-allow-origin']).toBeUndefined();
    }
    const none = await api().get(`${API}/health`);
    expect(none.status).toBe(200);
    expect(none.headers['access-control-allow-origin']).toBeUndefined();
    const pre = await api()
      .options(`${API}/campaigns`)
      .set('Origin', 'https://campagne.sengp.co')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Authorization, Content-Type, Idempotency-Key');
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-methods']).toBe('GET,POST,PATCH,PUT,OPTIONS');
    expect(pre.headers['access-control-allow-headers']).toBe('Authorization,Content-Type,Idempotency-Key');
    expect(pre.headers['access-control-allow-credentials']).toBeUndefined();
    const bad = await api().options(`${API}/campaigns`).set('Origin', 'https://sengp.co').set('Access-Control-Request-Method', 'POST');
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('authentification des comptes Enquête', () => {
  it('connecte avec le bon mot de passe, refuse les autres avec un message unique (error = message)', async () => {
    const inv = await mk('investigator');
    const bad = await login(inv.email, 'wrong-password-123');
    const unknown = await login('nobody@survey.test', 'wrong-password-123');
    expect(bad.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(bad.body.message).toBe(unknown.body.message);
    expect(bad.body.error).toBe(bad.body.message);
    expect(bad.body).toEqual(unknown.body);
    const me = await api().get(`${API}/auth/me`).set(sAuth(inv));
    expect(me.status).toBe(200);
    expect(me.body.data.account.role).toBe('investigator');
    expect(JSON.stringify(me.body)).not.toMatch(/password_hash|token_version|failed_attempts|locked_until/);
  });

  it('au 6e essai : 429 avec Retry-After, même avec le bon mot de passe', async () => {
    const inv = await mk('investigator');
    for (let i = 0; i < 5; i++) expect((await login(inv.email, 'wrong-password-123')).status).toBe(401);
    const locked = await login(inv.email, PW);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
    expect(locked.body.error).toBe(locked.body.message);
    // Les anciennes colonnes de verrouillage ne sont plus écrites.
    const row = (await sql('SELECT failed_attempts, locked_until FROM survey.accounts WHERE id = $1', [inv.id])).rows[0];
    expect(row.failed_attempts).toBe(0);
    expect(row.locked_until).toBeNull();
  });

  it('un e-mail inconnu est compté exactement comme un compte réel', async () => {
    for (let i = 0; i < 5; i++) expect((await login('ghost@survey.test', 'wrong-password-123')).status).toBe(401);
    const r = await login('ghost@survey.test', 'wrong-password-123');
    expect(r.status).toBe(429);
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
    // La casse et les espaces ne contournent pas le compteur.
    expect((await login('  GHOST@survey.test ', 'wrong-password-123')).status).toBe(429);
  });

  it('les succès ne consomment pas le quota d\'échecs', async () => {
    const inv = await mk('investigator'); // mk a déjà réalisé une connexion réussie
    for (let i = 0; i < 4; i++) expect((await login(inv.email, 'wrong-password-123')).status).toBe(401);
    for (let i = 0; i < 6; i++) expect((await login(inv.email, PW)).status).toBe(200);
    expect((await login(inv.email, 'wrong-password-123')).status).toBe(401); // 5e échec
    expect((await login(inv.email, PW)).status).toBe(429);
  });

  it('le reset du mot de passe par l\'administrateur remet le compteur du compte à zéro, et seulement le sien', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    const other = await mk('investigator');
    for (const u of [inv, other]) for (let i = 0; i < 5; i++) await login(u.email, 'wrong-password-123');
    expect((await login(inv.email, PW)).status).toBe(429);
    const reset = await api().post(`${API}/accounts/${inv.id}/reset-password`).set(sAuth(admin)).send({ password: 'Nouveau-Passw0rd!' });
    expect(reset.status).toBe(200);
    const again = await login(inv.email, 'Nouveau-Passw0rd!');
    expect(again.status).toBe(200);
    expect(again.body.data.account.must_change_password).toBe(true);
    // Le compteur d'un AUTRE compte n'est pas touché par ce reset.
    expect((await login(other.email, PW)).status).toBe(429);
  });

  it('exige le changement du mot de passe provisoire avant tout autre usage', async () => {
    const inv = await mk('investigator', { mustChange: true });
    const blocked = await api().get(`${API}/responses`).set(sAuth(inv));
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('PASSWORD_CHANGE_REQUIRED');
    const changed = await api().post(`${API}/auth/change-password`).set(sAuth(inv)).send({ current_password: PW, new_password: 'Another-Passw0rd!' });
    expect(changed.status).toBe(200);
    // L'ancien jeton est révoqué, le nouveau fonctionne.
    expect((await api().get(`${API}/responses`).set(sAuth(inv))).status).toBe(401);
    expect((await api().get(`${API}/responses`).set({ Authorization: `Bearer ${changed.body.data.token}` })).status).toBe(200);
  });

  it('refuse un mot de passe trop court à la création, et ne renvoie jamais la valeur rejetée', async () => {
    const admin = await mk('survey_admin');
    const r = await api().post(`${API}/investigators`).set(sAuth(admin)).send({ email: 'x@survey.test', full_name: 'X Y', password: 'short' });
    expect(r.status).toBe(400);
    expect((await sql(`SELECT 1 FROM survey.accounts WHERE email = 'x@survey.test'`)).rowCount).toBe(0);
    const v = await api().post(`${API}/investigators`).set(sAuth(admin)).send({ email: 'not-an-email-secret', full_name: 'X Y', password: PW });
    expect(v.status).toBe(400);
    expect(v.body.error).toBe(v.body.message);
    expect(JSON.stringify(v.body)).not.toContain('not-an-email-secret');
    for (const e of v.body.errors) expect(Object.keys(e).sort()).toEqual(['field', 'message']);
  });

  it('refuse un mot de passe de connexion démesuré sans le refléter', async () => {
    const r = await api().post(`${API}/auth/login`).send({ email: 'someone@survey.test', password: 'SecretPassword-123'.repeat(100) });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).not.toContain('SecretPassword');
  });
});

describe('isolation des jetons : SEN GP et Enquête', () => {
  it('un jeton Enquête n\'ouvre AUCUN point d\'accès SEN GP : ces routes n\'existent pas dans ce service (404)', async () => {
    const admin = await mk('survey_admin');
    for (const path of ['/api/v1/admin/stats', '/api/v1/admin/users', '/api/v1/missions', '/api/v1/users/profile', '/api/v1/wallet/balance', '/api/v1/notifications', '/api/v1/auth/login']) {
      const r = await api().get(path).set(sAuth(admin));
      expect(r.status).toBe(404);
    }
  });

  it('un jeton SEN GP (autre secret, autre audience) n\'ouvre AUCUN point d\'accès de l\'Enquête : 401', async () => {
    const main = process.env.JWT_SECRET as string;
    const claims = { id: NIL_UUID, userId: NIL_UUID, email: 'user@sengp.co', user_type: 'admin', role: 'admin' };
    const tokens = [
      jwt.sign(claims, main),
      jwt.sign(claims, main, { audience: 'sengp' }),
      jwt.sign(claims, main, { audience: SURVEY_AUDIENCE, issuer: SURVEY_ISSUER }),
      jwt.sign({ ...claims, sub: NIL_UUID }, SURVEY_SECRET), // bon secret mais sans audience ni émetteur
    ];
    for (const t of tokens) {
      for (const [method, path] of [['get', '/auth/me'], ['get', '/accounts'], ['get', '/responses'], ['get', '/campaigns'], ['post', '/responses']] as const) {
        const r = await (api() as any)[method](`${API}${path}`).set({ Authorization: `Bearer ${t}` }).send({});
        expect(r.status).toBe(401);
      }
    }
  });

  it('refuse un jeton forgé : mauvaise audience, mauvais émetteur, mauvais secret, sans signature, expiré', async () => {
    const inv = await mk('investigator');
    const claims = { sub: inv.id, role: 'investigator', tv: 0 };
    const wrongAudience = jwt.sign(claims, SURVEY_SECRET, { audience: 'sengp', issuer: SURVEY_ISSUER });
    const noAudience = jwt.sign(claims, SURVEY_SECRET, { issuer: SURVEY_ISSUER });
    const wrongIssuer = jwt.sign(claims, SURVEY_SECRET, { audience: SURVEY_AUDIENCE, issuer: 'other' });
    const mainSecret = jwt.sign(claims, process.env.JWT_SECRET as string, { audience: SURVEY_AUDIENCE, issuer: SURVEY_ISSUER });
    const unsigned = jwt.sign(claims, '', { algorithm: 'none', audience: SURVEY_AUDIENCE, issuer: SURVEY_ISSUER } as jwt.SignOptions);
    const expired = jwt.sign(claims, SURVEY_SECRET, { audience: SURVEY_AUDIENCE, issuer: SURVEY_ISSUER, expiresIn: -10 });
    for (const t of [wrongAudience, noAudience, wrongIssuer, mainSecret, unsigned, expired]) {
      expect((await api().get(`${API}/auth/me`).set({ Authorization: `Bearer ${t}` })).status).toBe(401);
    }
    // Contrôle : le même contenu, bien signé, passe (le test échoue pour la bonne raison).
    const ok = jwt.sign(claims, SURVEY_SECRET, { audience: SURVEY_AUDIENCE, issuer: SURVEY_ISSUER });
    expect((await api().get(`${API}/auth/me`).set({ Authorization: `Bearer ${ok}` })).status).toBe(200);
  });

  it('le jeton émis par la connexion porte l\'audience et l\'émetteur Survey, et n\'est pas valable avec le secret SEN GP', async () => {
    const inv = await mk('investigator');
    const decoded = jwt.verify(inv.token, SURVEY_SECRET, { audience: 'survey', issuer: 'sengp-survey' }) as jwt.JwtPayload;
    expect(decoded.aud).toBe('survey');
    expect(decoded.iss).toBe('sengp-survey');
    expect(decoded.sub).toBe(inv.id);
    expect(() => jwt.verify(inv.token, process.env.JWT_SECRET as string)).toThrow();
  });

  it('un jeton dont le rôle ne correspond plus au compte est refusé', async () => {
    const inv = await mk('investigator');
    const escalated = jwt.sign({ sub: inv.id, role: 'survey_admin', tv: 0 }, SURVEY_SECRET, { audience: SURVEY_AUDIENCE, issuer: SURVEY_ISSUER });
    expect((await api().get(`${API}/accounts`).set({ Authorization: `Bearer ${escalated}` })).status).toBe(401);
  });
});

describe('rôles et comptes', () => {
  it('les routes générales de comptes n\'existent plus (404) : POST /accounts, PATCH /accounts/:id', async () => {
    const admin = await mk('survey_admin');
    const body = { email: 'new@survey.test', full_name: 'New Person', role: 'investigator', password: PW };
    expect((await api().post(`${API}/accounts`).set(sAuth(admin)).send(body)).status).toBe(404);
    expect((await api().patch(`${API}/accounts/${admin.id}`).set(sAuth(admin)).send({ role: 'investigator' })).status).toBe(404);
    expect((await sql(`SELECT 1 FROM survey.accounts WHERE email = 'new@survey.test'`)).rowCount).toBe(0);
  });

  it('seul survey_admin crée des comptes (enquêteurs, superviseurs), liste les comptes et les réinitialise', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const inv = await mk('investigator');
    const body = { email: 'new@survey.test', full_name: 'New Person', password: PW };
    expect((await api().post(`${API}/investigators`).set(sAuth(inv)).send(body)).status).toBe(403);
    expect((await api().post(`${API}/investigators`).set(sAuth(sup)).send(body)).status).toBe(403);
    expect((await api().post(`${API}/supervisors`).set(sAuth(sup)).send(body)).status).toBe(403);
    expect((await api().get(`${API}/accounts`).set(sAuth(inv))).status).toBe(403);
    expect((await api().post(`${API}/accounts/${inv.id}/reset-password`).set(sAuth(sup)).send({ password: PW })).status).toBe(403);
    const created = await api().post(`${API}/investigators`).set(sAuth(admin)).send(body);
    expect(created.status).toBe(201);
    expect(created.body.data.must_change_password).toBe(true);
    expect(created.body.data.role).toBe('investigator');
    expect(JSON.stringify(created.body)).not.toMatch(/password_hash/);
    expect((await api().post(`${API}/investigators`).set(sAuth(admin)).send(body)).status).toBe(409);
    // Le rôle ne se choisit pas dans le corps.
    expect((await api().post(`${API}/investigators`).set(sAuth(admin)).send({ ...body, email: 'role@survey.test', role: 'survey_admin' })).status).toBe(400);
  });

  it('un superviseur ne voit que son équipe', async () => {
    const admin = await mk('survey_admin');
    const supA = await mk('supervisor');
    const supB = await mk('supervisor');
    const invA = await mk('investigator', { supervisor_id: supA.id });
    await mk('investigator', { supervisor_id: supB.id });
    const list = await api().get(`${API}/accounts`).set(sAuth(supA));
    expect(list.body.data.map((a: any) => a.id)).toEqual([invA.id]);
    expect((await api().get(`${API}/accounts`).set(sAuth(admin))).body.data.length).toBe(5);
  });

  it('garde-fous de service : pas de changement de son propre rôle/statut, dernier administrateur protégé', async () => {
    const admin = await mk('survey_admin');
    await expect(updateAccount(admin.id, { role: 'investigator' }, admin.id)).rejects.toMatchObject({ status: 403 });
    await expect(updateAccount(admin.id, { status: 'suspended' }, admin.id)).rejects.toMatchObject({ status: 403 });
    const other = await mk('survey_admin');
    await expect(updateAccount(other.id, { status: 'suspended' }, admin.id)).resolves.toMatchObject({ status: 'suspended' });
    // Le dernier administrateur actif est protégé même contre une action indirecte.
    await expect(updateAccount(admin.id, { status: 'suspended' }, other.id)).rejects.toMatchObject({ status: 409 });
  });

  it('le rôle survey_app ne peut pas attribuer survey_admin par INSERT ou UPDATE SQL direct', async () => {
    const appPool = getSurveyPool();
    await expect(appPool.query(
      `INSERT INTO survey.accounts (email, full_name, password_hash, role) VALUES ($1, $2, $3, 'survey_admin')`,
      ['direct-admin@survey.test', 'Direct Admin', 'not-a-real-bcrypt-hash']
    )).rejects.toMatchObject({ code: '42501' });
    const investigator = await mk('investigator');
    await expect(appPool.query(`UPDATE survey.accounts SET role = 'survey_admin' WHERE id = $1`, [investigator.id]))
      .rejects.toMatchObject({ code: '42501' });
    expect((await sql(`SELECT role FROM survey.accounts WHERE id = $1`, [investigator.id])).rows[0].role).toBe('investigator');
    expect((await sql(`SELECT count(*)::int n FROM survey.accounts WHERE email = 'direct-admin@survey.test'`)).rows[0].n).toBe(0);
  });

  it('suspendre un compte coupe ses sessions ouvertes', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    expect((await api().get(`${API}/responses`).set(sAuth(inv))).status).toBe(200);
    expect((await api().post(`${API}/investigators/${inv.id}/status`).set(sAuth(admin)).send({ status: 'suspended' })).status).toBe(200);
    expect((await api().get(`${API}/responses`).set(sAuth(inv))).status).toBe(401);
    expect((await login(inv.email, PW)).status).toBe(401);
  });

  it('les actions sensibles sont inscrites au journal, sans mot de passe, e-mail ni adresse IP', async () => {
    const admin = await mk('survey_admin');
    const created = await api().post(`${API}/investigators`).set(sAuth(admin)).send({ email: 'audit@survey.test', full_name: 'Audit Case', password: PW });
    await login(admin.email, 'wrong-password-123');
    await api().post(`${API}/accounts/${created.body.data.id}/reset-password`).set(sAuth(admin)).send({ password: 'Reset-Passw0rd-Long' });
    const rows = (await sql('SELECT action, metadata, ip FROM survey.audit_log')).rows;
    const actions = rows.map((r: any) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['auth.login', 'account.created', 'auth.login_failed', 'account.password_reset']));
    expect(JSON.stringify(rows)).not.toContain(PW);
    expect(JSON.stringify(rows)).not.toContain('wrong-password-123');
    expect(JSON.stringify(rows)).not.toContain('Reset-Passw0rd-Long');
    expect(JSON.stringify(rows)).not.toContain('audit@survey.test');
    // Jamais d'adresse IP, même derrière un en-tête X-Forwarded-For.
    await api().post(`${API}/auth/login`).set('X-Forwarded-For', '203.0.113.7').send({ email: admin.email, password: PW });
    const ips = (await sql('SELECT ip FROM survey.audit_log')).rows.map((r: any) => r.ip);
    expect(ips.length).toBeGreaterThan(3);
    expect(ips.every((x: unknown) => x === null)).toBe(true);
    expect((await sql(`SELECT action FROM survey.audit_log WHERE action IN ('campaign.updated','campaign.status_changed','campaign.deleted')`)).rowCount).toBe(0);
  });
});

describe('cloisonnement des enregistrements', () => {
  it('un enquêteur ne voit pas l\'enregistrement d\'un autre ; la lecture par identifiant n\'existe plus (404)', async () => {
    const sup = await mk('supervisor');
    const invA = await mk('investigator', { supervisor_id: sup.id });
    const invB = await mk('investigator', { supervisor_id: sup.id });
    const created = await api().post(`${API}/responses`).set(sAuth(invA)).send(interviewBody(questionnaireId));
    expect(created.status).toBe(201);
    const id = created.body.data.id;

    const readByB = await api().get(`${API}/responses/${id}`).set(sAuth(invB));
    const missing = await api().get(`${API}/responses/${NIL_UUID}`).set(sAuth(invB));
    expect(readByB.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(readByB.body).toEqual(missing.body);
    expect((await api().get(`${API}/responses/${id}`).set(sAuth(invA))).status).toBe(404); // la route n'existe plus, même pour l'auteur
    expect((await api().get(`${API}/responses`).set(sAuth(invB))).body.data).toEqual([]);
    expect((await api().get(`${API}/responses`).set(sAuth(invA))).body.data).toHaveLength(1);
  });

  it('un superviseur voit son équipe seulement ; l\'administrateur voit tout', async () => {
    const admin = await mk('survey_admin');
    const supA = await mk('supervisor');
    const supB = await mk('supervisor');
    const invA = await mk('investigator', { supervisor_id: supA.id });
    const invB = await mk('investigator', { supervisor_id: supB.id });
    const ra = (await api().post(`${API}/responses`).set(sAuth(invA)).send(interviewBody(questionnaireId))).body.data.id;
    await api().post(`${API}/responses`).set(sAuth(invB)).send(interviewBody(questionnaireId));
    expect((await api().get(`${API}/responses`).set(sAuth(supA))).body.data.map((r: any) => r.id)).toEqual([ra]);
    expect((await api().get(`${API}/responses`).set(sAuth(admin))).body.data).toHaveLength(2);
    // Seuls les enquêteurs créent des réponses.
    expect((await api().post(`${API}/responses`).set(sAuth(supA)).send(interviewBody(questionnaireId))).status).toBe(403);
    expect((await api().post(`${API}/responses`).set(sAuth(admin)).send(interviewBody(questionnaireId))).status).toBe(403);
  });

  it('exige le consentement explicite (true), sa version, le questionnaire et des réponses : plus de « consentement seul »', async () => {
    const inv = await mk('investigator');
    const post = (b: object) => api().post(`${API}/responses`).set(sAuth(inv)).send(b);
    expect((await post({ consent_given: false, consent_text_version: 'consent-v1' })).status).toBe(400);
    expect((await post({ consent_given: true })).status).toBe(400);
    expect((await post({ consent_given: 'true', consent_text_version: 'consent-v1' })).status).toBe(400);
    // Consentement seul (ancien mode) : refusé.
    expect((await post({ consent_given: true, consent_text_version: 'consent-v1' })).status).toBe(400);
    expect((await post({ consent_given: true, consent_text_version: 'consent-v1', questionnaire_id: questionnaireId })).status).toBe(400);
    expect((await post(interviewBody(questionnaireId, { answers: {} }))).status).toBe(400);
    expect((await post(interviewBody(questionnaireId, { answers: [] }))).status).toBe(400);
    expect((await post(interviewBody(questionnaireId, { consent_given: false }))).status).toBe(400);
    expect((await sql('SELECT COUNT(*)::int AS n FROM survey.responses')).rows[0].n).toBe(0);
    expect((await post(interviewBody(questionnaireId))).status).toBe(201);
  });

  it('est idempotent sur client_uuid, refuse l\'identifiant d\'un autre enquêteur ; la référence d\'effacement n\'est remise qu\'une fois', async () => {
    const invA = await mk('investigator');
    const invB = await mk('investigator');
    const client_uuid = '11111111-1111-4111-8111-111111111111';
    const body = interviewBody(questionnaireId, { client_uuid });
    const first = await api().post(`${API}/responses`).set(sAuth(invA)).send(body);
    const again = await api().post(`${API}/responses`).set(sAuth(invA)).send(body);
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body.data.id).toBe(first.body.data.id);
    expect(first.body.data.erasure_reference).toMatch(/^v1-([0-9a-f]{4}-){7}[0-9a-f]{4}$/);
    expect(again.body.data.erasure_reference).toBe(first.body.data.erasure_reference);
    expect((await api().post(`${API}/responses`).set(sAuth(invB)).send(interviewBody(questionnaireId, { client_uuid }))).status).toBe(409);
    expect((await sql('SELECT COUNT(*)::int AS n FROM survey.responses')).rows[0].n).toBe(1);
    const list = await api().get(`${API}/responses`).set(sAuth(invA));
    expect(JSON.stringify(list.body)).not.toMatch(/erasure|Awa|Diop/);
    // Seul le HMAC est stocké, jamais la référence elle-même.
    const stored = (await sql('SELECT erasure_ref_hmac FROM survey.responses')).rows[0].erasure_ref_hmac as Buffer;
    expect(stored.toString('hex')).not.toBe(first.body.data.erasure_reference.replace(/-/g, ''));
  });
});

describe('permissions de la base : le rôle Enquête ne touche pas aux données SEN GP', () => {
  it('passe toutes les vérifications d\'isolation', async () => {
    await sql(`INSERT INTO public.users (email) VALUES ('main@sengp.test')`); // des lignes existent dans public.users
    const results = await checkIsolation(appUrl());
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(results.length).toBeGreaterThanOrEqual(20);
  });

  it('refuse la lecture, l\'écriture et la création dans le schéma public', async () => {
    await sql(`INSERT INTO public.users (email) VALUES ('main@sengp.test')`);
    const p = getSurveyPool();
    for (const q of [
      'SELECT * FROM public.users',
      'SELECT * FROM public.missions',
      'SELECT * FROM public.payments',
      'UPDATE public.users SET email = email',
      'DELETE FROM public.trips',
      'CREATE TABLE public.leak (id int)',
      'DROP TABLE public.users',
    ]) {
      await expect(p.query(q)).rejects.toMatchObject({ code: '42501' });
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
    await expect(p.query('SELECT * FROM survey.audit_log')).rejects.toMatchObject({ code: '42501' });
  });

  it('le rôle applicatif ne modifie ni ne supprime les entretiens, réponses, comptes ou campagnes', async () => {
    const inv = await mk('investigator');
    await api().post(`${API}/responses`).set(sAuth(inv)).send(interviewBody(questionnaireId));
    const p = getSurveyPool();
    for (const q of [
      `UPDATE survey.responses SET status = 'valid'`,
      'DELETE FROM survey.responses',
      'TRUNCATE survey.responses CASCADE',
      `UPDATE survey.answers SET value = '1'::jsonb`,
      'DELETE FROM survey.answers',
      'UPDATE survey.respondent_identity SET first_name = first_name',
      'DELETE FROM survey.respondent_identity',
      'DELETE FROM survey.respondent_contacts',
      'DELETE FROM survey.accounts',
      'DELETE FROM survey.campaigns',
      'DELETE FROM survey.idempotency_keys',
      'SELECT * FROM survey.rate_events',
    ]) {
      await expect(p.query(q)).rejects.toMatchObject({ code: '42501' });
    }
    expect((await sql('SELECT COUNT(*)::int AS n FROM survey.responses')).rows[0].n).toBe(1);
  });

  it('les migrations se rejouent sans effet et le schéma public est inchangé', async () => {
    const pub = () => sql(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`).then((r) => r.rows[0].n);
    const before = await pub();
    const again = await runSurveyMigrations({ migratorUrl: migratorUrl() });
    expect(again.applied).toEqual([]);
    expect(await pub()).toBe(before);
    const tables = (await sql(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'survey' ORDER BY 1`)).rows.map((r: any) => r.table_name);
    expect(tables).toEqual(expect.arrayContaining(['accounts', 'responses', 'answers', 'respondent_contacts', 'audit_log', 'campaigns', 'questionnaires', 'idempotency_keys']));
    // Aucune clé étrangère du schéma survey vers le schéma public.
    const fk = (await sql(`
      SELECT count(*)::int AS n FROM information_schema.table_constraints tc
        JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name
       WHERE tc.table_schema = 'survey' AND tc.constraint_type = 'FOREIGN KEY' AND ccu.table_schema = 'public'`)).rows[0].n;
    expect(fk).toBe(0);
  });
});
