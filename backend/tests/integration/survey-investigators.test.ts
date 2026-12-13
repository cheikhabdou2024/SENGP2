import crypto from 'crypto';
import pool from '../../src/config/database';
import { closeSurveyPool } from '../../src/survey/db';
import { runSurveyMigrations } from '../../src/survey/migrate';
import { createAccount, updateAccount } from '../../src/survey/accounts.service';
import { SurveyRole } from '../../src/survey/permissions';
import { api, closeDatabase, resetData, setupDatabase } from './helpers';

/**
 * Gestion des enquêteurs (phase 3.5) : liste filtrée et agrégats, création (rôle imposé), fiche, modification, suspension /
 * réactivation, réinitialisation du mot de passe (contrat existant), audit, droits. Base de test jetable uniquement (env.ts).
 */
const APP_PASSWORD = 'survey-app-test-pw-9f2c';
const PW = 'Survey-Passw0rd!';
const B = '/api/v1/survey/investigators';
let surveyUrl = '';
let counter = 0;

beforeAll(async () => {
  await setupDatabase();
  const adminUrl = process.env.TEST_DATABASE_URL as string;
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
  await pool.query('TRUNCATE survey.accounts, survey.responses, survey.audit_log, survey.questionnaires, survey.campaigns RESTART IDENTITY CASCADE');
  process.env.SURVEY_DATABASE_URL = surveyUrl;
  process.env.SURVEY_JWT_SECRET = 'survey-integration-test-secret-0123456789';
});
afterAll(async () => {
  await closeSurveyPool();
  await closeDatabase();
});

interface Login { id: string; token: string; email: string }
async function mk(role: SurveyRole, opts: { name?: string; zone?: string; supervisor_id?: string; status?: string; email?: string } = {}): Promise<Login> {
  counter += 1;
  const email = opts.email || `${role}${counter}@inv.test`;
  const a = await createAccount({ email, full_name: opts.name || `Compte ${counter}`, role, password: PW, zone: opts.zone, supervisor_id: opts.supervisor_id }, null);
  await pool.query('UPDATE survey.accounts SET must_change_password = FALSE WHERE id = $1', [a.id]);
  if (opts.status && opts.status !== 'active') await pool.query('UPDATE survey.accounts SET status = $2 WHERE id = $1', [a.id, opts.status]);
  const res = opts.status && opts.status !== 'active' ? null : await api().post('/api/v1/survey/auth/login').send({ email, password: PW });
  return { id: a.id, token: res ? res.body.data.token : '', email };
}
const H = (u: { token: string }) => ({ Authorization: `Bearer ${u.token}` });
const list = (admin: Login, qs = '') => api().get(`${B}${qs}`).set(H(admin));
const audit = async (action = 'account.updated') =>
  (await pool.query(`SELECT actor_id, actor_role, target_id, metadata FROM survey.audit_log WHERE action = $1 ORDER BY id`, [action])).rows;
const row = async (id: string) => (await pool.query('SELECT * FROM survey.accounts WHERE id = $1', [id])).rows[0];
const NEW = (over: Record<string, unknown> = {}) => ({ email: 'nouveau@inv.test', full_name: 'Awa Diop', password: 'Provisoire-2026', ...over });

describe('GET /survey/investigators : liste', () => {
  it('ne renvoie que des enquêteurs (jamais administrateurs ni superviseurs), sans empreinte de mot de passe', async () => {
    const admin = await mk('survey_admin');
    await mk('supervisor');
    await mk('investigator', { name: 'Aminata Ndiaye', zone: 'Dakar Centre' });
    const r = await list(admin);
    expect(r.status).toBe(200);
    expect(r.body.data.items).toHaveLength(1);
    expect(r.body.data.items[0]).toMatchObject({ full_name: 'Aminata Ndiaye', role: 'investigator', zone: 'Dakar Centre', status: 'active' });
    expect(JSON.stringify(r.body)).not.toMatch(/password_hash|token_version|failed_attempts|locked_until/);
  });

  it('indicateurs calculés sur TOUS les enquêteurs (pas sur la page) : total, actifs, suspendus, désactivés', async () => {
    const admin = await mk('survey_admin');
    for (let i = 0; i < 12; i += 1) await mk('investigator', { name: `Actif ${String(i).padStart(2, '0')}` });
    await mk('investigator', { status: 'suspended' });
    await mk('investigator', { status: 'suspended' });
    await mk('investigator', { status: 'disabled' });
    await mk('supervisor', { status: 'suspended' }); // ne compte pas
    const r = await list(admin, '?limit=5&offset=5&status=active&q=Actif');
    expect(r.body.data.items).toHaveLength(5);
    expect(r.body.data.total).toBe(12);
    expect(r.body.data.summary).toEqual({ total: 15, active: 12, suspended: 2, disabled: 1 });
  });

  it('recherche littérale, sans casse ni accents, sur le nom et l’e-mail ; filtres statut et zone ; pagination', async () => {
    const admin = await mk('survey_admin');
    await mk('investigator', { name: 'Aïssatou Bâ', zone: 'Dakar Centre', email: 'aissatou@inv.test' });
    await mk('investigator', { name: 'Mamadou Fall', zone: 'Thiès', email: 'mfall@inv.test' });
    await mk('investigator', { name: 'Fatou 100%', zone: 'Thiès', email: 'f_100@inv.test', status: 'suspended' });
    const names = async (qs: string) => (await list(admin, qs)).body.data.items.map((x: any) => x.full_name);
    expect(await names('?q=aissatou')).toEqual(['Aïssatou Bâ']);
    expect(await names('?q=AISSATOU')).toEqual(['Aïssatou Bâ']);
    expect(await names('?q=ba')).toContain('Aïssatou Bâ');
    expect(await names('?q=MFALL@')).toEqual(['Mamadou Fall']);
    expect(await names(`?q=${encodeURIComponent('%')}`)).toEqual(['Fatou 100%']); // aucun caractère générique
    expect(await names(`?q=${encodeURIComponent('_')}`)).toEqual(['Fatou 100%']); // « _ » littéral (e-mail f_100)
    expect(await names('?status=suspended')).toEqual(['Fatou 100%']);
    expect(await names(`?zone=${encodeURIComponent('Thiès')}`)).toEqual(['Fatou 100%', 'Mamadou Fall']);
    expect(await names(`?zone=${encodeURIComponent('Thiès')}&status=active`)).toEqual(['Mamadou Fall']);
    expect(await names('?q=zzz')).toEqual([]);
    const p = await list(admin, '?limit=2&offset=2');
    expect(p.body.data.items).toHaveLength(1);
    expect(p.body.data.total).toBe(3);
  });

  it('liste des zones : celles qui existent réellement, sans doublon ni valeur vide', async () => {
    const admin = await mk('survey_admin');
    await mk('investigator', { zone: 'Thiès' });
    await mk('investigator', { zone: 'Thiès' });
    await mk('investigator', { zone: 'Dakar Centre' });
    await mk('investigator');
    await mk('supervisor', { zone: 'Zone superviseur' });
    expect((await list(admin)).body.data.zones).toEqual(['Dakar Centre', 'Thiès']);
  });

  it('paramètres invalides : 400', async () => {
    const admin = await mk('survey_admin');
    for (const qs of ['?status=x', '?limit=0', '?limit=500', '?offset=-1']) expect((await list(admin, qs)).status).toBe(400);
  });

  it('droits : sans jeton 401 ; superviseur et enquêteur 403 (liste, fiche, création, modification, statut)', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    expect((await api().get(B)).status).toBe(401);
    for (const who of [await mk('supervisor'), inv]) {
      expect((await list(who)).status).toBe(403);
      expect((await api().get(`${B}/${inv.id}`).set(H(who))).status).toBe(403);
      expect((await api().post(B).set(H(who)).send(NEW())).status).toBe(403);
      expect((await api().patch(`${B}/${inv.id}`).set(H(who)).send({ zone: 'X' })).status).toBe(403);
      expect((await api().post(`${B}/${inv.id}/status`).set(H(who)).send({ status: 'suspended' })).status).toBe(403);
    }
    expect((await list(admin)).status).toBe(200);
  });
});

describe('POST /survey/investigators : création', () => {
  it('crée un enquêteur : rôle imposé, mot de passe provisoire à changer, aucun hash exposé, audit', async () => {
    const admin = await mk('survey_admin');
    const r = await api().post(B).set(H(admin)).send(NEW({ zone: 'Dakar Centre' }));
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ email: 'nouveau@inv.test', full_name: 'Awa Diop', role: 'investigator', status: 'active', zone: 'Dakar Centre', supervisor_id: null, must_change_password: true });
    expect(JSON.stringify(r.body)).not.toMatch(/password_hash|Provisoire-2026/);
    const a = (await audit('account.created'))[0];
    expect(a).toMatchObject({ actor_id: admin.id, actor_role: 'survey_admin', target_id: r.body.data.id, metadata: { role: 'investigator' } });
    // Le nouvel enquêteur doit changer son mot de passe à la première connexion.
    const login = await api().post('/api/v1/survey/auth/login').send({ email: 'nouveau@inv.test', password: 'Provisoire-2026' });
    expect(login.status).toBe(200);
    expect(login.body.data.account.must_change_password).toBe(true);
  });

  it('impose le rôle côté serveur : un rôle ou un statut envoyé est refusé et rien n’est créé', async () => {
    const admin = await mk('survey_admin');
    for (const extra of [{ role: 'survey_admin' }, { role: 'investigator' }, { role: 'supervisor' }, { status: 'disabled' }]) {
      expect((await api().post(B).set(H(admin)).send(NEW(extra))).status).toBe(400);
    }
    expect((await pool.query(`SELECT COUNT(*)::int n FROM survey.accounts WHERE email = 'nouveau@inv.test'`)).rows[0].n).toBe(0);
  });

  it('superviseur facultatif ; superviseur actif accepté ; suspendu, désactivé, non-superviseur ou inconnu refusés', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const ok = await api().post(B).set(H(admin)).send(NEW({ supervisor_id: sup.id }));
    expect(ok.status).toBe(201);
    expect(ok.body.data.supervisor_id).toBe(sup.id);
    const suspended = await mk('supervisor', { status: 'suspended' });
    const disabled = await mk('supervisor', { status: 'disabled' });
    const other = await mk('survey_admin');
    let i = 0;
    for (const bad of [suspended.id, disabled.id, other.id, crypto.randomUUID()]) {
      i += 1;
      const r = await api().post(B).set(H(admin)).send(NEW({ email: `bad${i}@inv.test`, supervisor_id: bad }));
      expect(r.status).toBe(400);
    }
    expect((await pool.query(`SELECT COUNT(*)::int n FROM survey.accounts WHERE email LIKE 'bad%'`)).rows[0].n).toBe(0);
  });

  it('e-mail déjà utilisé (casse ignorée) : 409 ; mot de passe invalide : 400 ; champs invalides : 400', async () => {
    const admin = await mk('survey_admin');
    await mk('investigator', { email: 'deja@inv.test' });
    expect((await api().post(B).set(H(admin)).send(NEW({ email: 'DEJA@inv.test' }))).status).toBe(409);
    expect((await api().post(B).set(H(admin)).send(NEW({ password: 'court' }))).status).toBe(400);
    expect((await api().post(B).set(H(admin)).send(NEW({ password: 'é'.repeat(37) }))).status).toBe(400); // 74 octets > 72
    expect((await api().post(B).set(H(admin)).send(NEW({ email: 'pas-un-email' }))).status).toBe(400);
    expect((await api().post(B).set(H(admin)).send(NEW({ full_name: 'A' }))).status).toBe(400);
    expect((await api().post(B).set(H(admin)).send(NEW({ supervisor_id: 'x' }))).status).toBe(400);
    expect((await api().post(B).set(H(admin)).send({ email: 'x@inv.test', full_name: 'Sans mot de passe' })).status).toBe(400);
  });
});

describe('GET /survey/investigators/:id : fiche', () => {
  it('renvoie la fiche avec le superviseur rattaché (nom, statut) ; 404 pour un identifiant inconnu ou qui n’est pas un enquêteur ; 400 si invalide', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor', { name: 'Superviseur Un' });
    const inv = await mk('investigator', { name: 'Ibrahima Diallo', supervisor_id: sup.id });
    const r = await api().get(`${B}/${inv.id}`).set(H(admin));
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ id: inv.id, role: 'investigator', supervisor: { id: sup.id, full_name: 'Superviseur Un', status: 'active' } });
    expect(JSON.stringify(r.body)).not.toMatch(/password_hash|token_version/);
    expect((await api().get(`${B}/${crypto.randomUUID()}`).set(H(admin))).status).toBe(404);
    expect((await api().get(`${B}/${sup.id}`).set(H(admin))).status).toBe(404);
    expect((await api().get(`${B}/${admin.id}`).set(H(admin))).status).toBe(404);
    expect((await api().get(`${B}/pas-un-uuid`).set(H(admin))).status).toBe(400);
  });
});

describe('PATCH /survey/investigators/:id : modification', () => {
  it('modifie nom, e-mail, zone et superviseur ; audit des champs ; sessions de l’enquêteur non coupées', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const inv = await mk('investigator', { name: 'Ancien Nom', zone: 'Thiès' });
    const r = await api().patch(`${B}/${inv.id}`).set(H(admin)).send({ full_name: 'Nouveau Nom', email: 'Nouveau.Mail@Inv.Test', zone: 'Dakar Centre', supervisor_id: sup.id });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ full_name: 'Nouveau Nom', email: 'nouveau.mail@inv.test', zone: 'Dakar Centre', role: 'investigator', status: 'active', supervisor: { id: sup.id } });
    const a = (await audit()).find((x) => x.target_id === inv.id)!;
    expect(a).toMatchObject({ actor_id: admin.id, actor_role: 'survey_admin' });
    expect(a.metadata.fields.sort()).toEqual(['email', 'full_name', 'supervisor_id', 'zone']);
    // Seules les informations changent : la session ouverte de l'enquêteur reste valable.
    expect((await api().get('/api/v1/survey/responses').set(H(inv))).status).toBe(200);
  });

  it('détache le superviseur (null) et vide la zone', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const inv = await mk('investigator', { supervisor_id: sup.id, zone: 'Thiès' });
    const r = await api().patch(`${B}/${inv.id}`).set(H(admin)).send({ supervisor_id: null, zone: '  ' });
    expect(r.status).toBe(200);
    expect(r.body.data.supervisor_id).toBeNull();
    expect(r.body.data.supervisor).toBeNull();
    expect(r.body.data.zone).toBeNull();
  });

  it('refuse un superviseur suspendu, désactivé ou qui n’est pas superviseur ; un rattachement inchangé à un superviseur devenu inactif reste possible', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const inv = await mk('investigator', { supervisor_id: sup.id });
    for (const bad of [(await mk('supervisor', { status: 'suspended' })).id, (await mk('supervisor', { status: 'disabled' })).id, (await mk('investigator')).id]) {
      expect((await api().patch(`${B}/${inv.id}`).set(H(admin)).send({ supervisor_id: bad })).status).toBe(400);
    }
    expect((await row(inv.id)).supervisor_id).toBe(sup.id);
    await pool.query(`UPDATE survey.accounts SET status = 'suspended' WHERE id = $1`, [sup.id]);
    expect((await api().patch(`${B}/${inv.id}`).set(H(admin)).send({ zone: 'Autre', supervisor_id: sup.id })).status).toBe(200);
  });

  it('le rôle et le statut ne se modifient pas depuis ce flux (400, rien n’est écrit)', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator', { name: 'Intact' });
    for (const extra of [{ role: 'supervisor' }, { role: 'survey_admin' }, { role: 'investigator' }, { status: 'suspended' }, { phone: '000' }]) {
      expect((await api().patch(`${B}/${inv.id}`).set(H(admin)).send({ full_name: 'Modifié', ...extra })).status).toBe(400);
    }
    const a = await row(inv.id);
    expect(a.role).toBe('investigator');
    expect(a.status).toBe('active');
    expect(a.full_name).toBe('Intact');
    expect(await audit()).toHaveLength(0);
  });

  it('e-mail déjà pris par un autre compte : 409 ; son propre e-mail : accepté ; corps vide ou invalide : 400', async () => {
    const admin = await mk('survey_admin');
    const other = await mk('investigator', { email: 'pris@inv.test' });
    const inv = await mk('investigator', { email: 'moi@inv.test' });
    expect((await api().patch(`${B}/${inv.id}`).set(H(admin)).send({ email: 'PRIS@inv.test' })).status).toBe(409);
    expect((await api().patch(`${B}/${inv.id}`).set(H(admin)).send({ email: 'MOI@inv.test' })).status).toBe(200);
    expect((await api().patch(`${B}/${inv.id}`).set(H(admin)).send({})).status).toBe(400);
    expect((await api().patch(`${B}/${inv.id}`).set(H(admin)).send({ email: 'pas-un-email' })).status).toBe(400);
    expect((await api().patch(`${B}/${inv.id}`).set(H(admin)).send({ full_name: 'A' })).status).toBe(400);
    expect((await row(other.id)).email).toBe('pris@inv.test');
  });

  it('cible qui n’est pas un enquêteur (administrateur, superviseur) : 404, aucune modification', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor', { name: 'Super' });
    expect((await api().patch(`${B}/${sup.id}`).set(H(admin)).send({ full_name: 'Piraté' })).status).toBe(404);
    expect((await api().patch(`${B}/${admin.id}`).set(H(admin)).send({ full_name: 'Piraté' })).status).toBe(404);
    expect((await row(sup.id)).full_name).toBe('Super');
    expect((await api().patch(`${B}/${crypto.randomUUID()}`).set(H(admin)).send({ zone: 'X' })).status).toBe(404);
  });
});

describe('POST /survey/investigators/:id/status : suspension et réactivation', () => {
  it('suspend (sessions coupées, connexion refusée), journalise de/vers, puis réactive', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    expect((await api().get('/api/v1/survey/responses').set(H(inv))).status).toBe(200);
    const s = await api().post(`${B}/${inv.id}/status`).set(H(admin)).send({ status: 'suspended' });
    expect(s.status).toBe(200);
    expect(s.body.data.status).toBe('suspended');
    expect((await api().get('/api/v1/survey/responses').set(H(inv))).status).toBe(401);
    expect((await api().post('/api/v1/survey/auth/login').send({ email: inv.email, password: PW })).status).toBe(403);
    const r = await api().post(`${B}/${inv.id}/status`).set(H(admin)).send({ status: 'active' });
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('active');
    expect((await api().post('/api/v1/survey/auth/login').send({ email: inv.email, password: PW })).status).toBe(200);
    const a = (await audit()).filter((x) => x.target_id === inv.id);
    expect(a.map((x) => x.metadata)).toEqual([{ fields: ['status'], from: 'active', to: 'suspended' }, { fields: ['status'], from: 'suspended', to: 'active' }]);
    expect(a[0]).toMatchObject({ actor_id: admin.id, actor_role: 'survey_admin' });
  });

  it('un compte désactivé n’est jamais réactivé ni suspendu depuis cet écran ; statut identique : 409 ; valeur invalide : 400', async () => {
    const admin = await mk('survey_admin');
    const off = await mk('investigator', { status: 'disabled' });
    for (const status of ['active', 'suspended']) {
      const r = await api().post(`${B}/${off.id}/status`).set(H(admin)).send({ status });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('ACCOUNT_DISABLED');
    }
    expect((await row(off.id)).status).toBe('disabled');
    const inv = await mk('investigator');
    expect((await api().post(`${B}/${inv.id}/status`).set(H(admin)).send({ status: 'active' })).status).toBe(409);
    for (const status of ['disabled', 'x', undefined]) expect((await api().post(`${B}/${inv.id}/status`).set(H(admin)).send({ status })).status).toBe(400);
    expect(await audit()).toHaveLength(0);
  });

  it('cible qui n’est pas un enquêteur : 404 ; dernier administrateur actif protégé même par le service', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    expect((await api().post(`${B}/${sup.id}/status`).set(H(admin)).send({ status: 'suspended' })).status).toBe(404);
    expect((await api().post(`${B}/${admin.id}/status`).set(H(admin)).send({ status: 'suspended' })).status).toBe(404);
    const other = await mk('survey_admin');
    await expect(updateAccount(admin.id, { status: 'suspended' }, other.id)).resolves.toBeDefined();
    await expect(updateAccount(other.id, { status: 'suspended' }, admin.id)).rejects.toMatchObject({ status: 409 });
  });
});

describe('POST /survey/accounts/:id/reset-password : contrat existant, utilisé par la fiche', () => {
  it('l’administrateur fournit le mot de passe provisoire (rien n’est généré ni renvoyé) ; changement exigé, sessions coupées, audit sans secret', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    const r = await api().post(`/api/v1/survey/accounts/${inv.id}/reset-password`).set(H(admin)).send({ password: 'Nouveau-Provisoire-1' });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toMatch(/Nouveau-Provisoire-1|password_hash/);
    expect((await row(inv.id)).must_change_password).toBe(true);
    expect((await api().get('/api/v1/survey/responses').set(H(inv))).status).toBe(401);
    expect((await api().post('/api/v1/survey/auth/login').send({ email: inv.email, password: PW })).status).toBe(401);
    const login = await api().post('/api/v1/survey/auth/login').send({ email: inv.email, password: 'Nouveau-Provisoire-1' });
    expect(login.status).toBe(200);
    expect(login.body.data.account.must_change_password).toBe(true);
    const a = (await audit('account.password_reset'))[0];
    expect(a).toMatchObject({ actor_id: admin.id, target_id: inv.id });
    expect(JSON.stringify(a.metadata)).not.toMatch(/Nouveau-Provisoire-1/);
  });

  it('mot de passe invalide : 400 ; compte inconnu : 404 ; droits : 403 pour superviseur et enquêteur', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    const url = (id: string) => `/api/v1/survey/accounts/${id}/reset-password`;
    expect((await api().post(url(inv.id)).set(H(admin)).send({ password: 'court' })).status).toBe(400);
    expect((await api().post(url(crypto.randomUUID())).set(H(admin)).send({ password: 'Valide-123456' })).status).toBe(404);
    expect((await api().post(url(inv.id)).set(H(await mk('supervisor'))).send({ password: 'Valide-123456' })).status).toBe(403);
    expect((await api().post(url(inv.id)).set(H(inv)).send({ password: 'Valide-123456' })).status).toBe(403);
  });
});

describe('GET /survey/accounts (existant) : alimente la liste des superviseurs actifs du formulaire', () => {
  it('l’administrateur y trouve les superviseurs avec leur statut, sans empreinte de mot de passe', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor', { name: 'Superviseur Actif' });
    await mk('supervisor', { status: 'suspended' });
    const r = await api().get('/api/v1/survey/accounts').set(H(admin));
    expect(r.status).toBe(200);
    const sups = r.body.data.filter((a: any) => a.role === 'supervisor' && a.status === 'active');
    expect(sups.map((a: any) => a.id)).toEqual([sup.id]);
    expect(JSON.stringify(r.body)).not.toMatch(/password_hash/);
  });
});
