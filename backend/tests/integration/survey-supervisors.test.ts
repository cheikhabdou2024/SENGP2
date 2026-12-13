import crypto from 'crypto';
import pool from '../../src/config/database';
import { closeSurveyPool } from '../../src/survey/db';
import { runSurveyMigrations } from '../../src/survey/migrate';
import { createAccount } from '../../src/survey/accounts.service';
import { SurveyRole } from '../../src/survey/permissions';
import { api, closeDatabase, resetData, setupDatabase } from './helpers';

/**
 * Gestion des superviseurs (phase 3.6) : liste filtrée, effectifs d'équipe, création (rôle imposé, aucun rattachement), fiche + équipe,
 * modification, suspension / réactivation (l'équipe n'est JAMAIS modifiée), réinitialisation, audit, droits. Base de test jetable (env.ts).
 */
const APP_PASSWORD = 'survey-app-test-pw-9f2c';
const PW = 'Survey-Passw0rd!';
const B = '/api/v1/survey/supervisors';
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
  const email = opts.email || `${role}${counter}@sup.test`;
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
const NEW = (over: Record<string, unknown> = {}) => ({ email: 'nouveau@sup.test', full_name: 'Mouhamed Sarr', password: 'Provisoire-2026', ...over });
/** Instantané des enquêteurs (id, statut, rattachement, version de jeton) : doit rester identique quoi qu'on fasse à un superviseur. */
const teamSnapshot = async () => JSON.stringify((await pool.query(`SELECT id, status, supervisor_id, token_version, full_name, zone, email FROM survey.accounts WHERE role = 'investigator' ORDER BY id`)).rows);

describe('GET /survey/supervisors : liste', () => {
  it('ne renvoie que des superviseurs (jamais administrateurs ni enquêteurs), sans empreinte de mot de passe', async () => {
    const admin = await mk('survey_admin');
    await mk('investigator');
    await mk('supervisor', { name: 'Mouhamed Sarr', zone: 'Dakar Centre' });
    const r = await list(admin);
    expect(r.status).toBe(200);
    expect(r.body.data.items).toHaveLength(1);
    expect(r.body.data.items[0]).toMatchObject({ full_name: 'Mouhamed Sarr', role: 'supervisor', zone: 'Dakar Centre', status: 'active', supervisor_id: null, team: { total: 0, active: 0, suspended: 0, disabled: 0 } });
    expect(JSON.stringify(r.body)).not.toMatch(/password_hash|token_version|failed_attempts|locked_until/);
  });

  it('effectifs d’équipe exacts (total, actifs, suspendus, désactivés) d’après supervisor_id ; autres superviseurs et autres rôles non comptés', async () => {
    const admin = await mk('survey_admin');
    const s1 = await mk('supervisor', { name: 'Alpha Sup' });
    const s2 = await mk('supervisor', { name: 'Bravo Sup' });
    await mk('supervisor', { name: 'Charlie Sup' });
    for (let i = 0; i < 3; i += 1) await mk('investigator', { supervisor_id: s1.id });
    await mk('investigator', { supervisor_id: s1.id, status: 'suspended' });
    await mk('investigator', { supervisor_id: s1.id, status: 'suspended' });
    await mk('investigator', { supervisor_id: s1.id, status: 'disabled' });
    await mk('investigator', { supervisor_id: s2.id });
    await mk('investigator'); // sans superviseur
    const items = (await list(admin)).body.data.items;
    const team = (name: string) => items.find((x: any) => x.full_name === name).team;
    expect(team('Alpha Sup')).toEqual({ total: 6, active: 3, suspended: 2, disabled: 1 });
    expect(team('Bravo Sup')).toEqual({ total: 1, active: 1, suspended: 0, disabled: 0 });
    expect(team('Charlie Sup')).toEqual({ total: 0, active: 0, suspended: 0, disabled: 0 });
  });

  it('l’effectif d’un superviseur suspendu reste complet', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor', { name: 'Suspendu Sup' });
    await mk('investigator', { supervisor_id: sup.id });
    await mk('investigator', { supervisor_id: sup.id });
    await pool.query(`UPDATE survey.accounts SET status = 'suspended' WHERE id = $1`, [sup.id]);
    expect((await list(admin)).body.data.items[0].team).toEqual({ total: 2, active: 2, suspended: 0, disabled: 0 });
  });

  it('indicateurs calculés sur TOUS les superviseurs (pas sur la page) ; recherche, filtres, pagination, zones', async () => {
    const admin = await mk('survey_admin');
    for (let i = 0; i < 12; i += 1) await mk('supervisor', { name: `Actif ${String(i).padStart(2, '0')}`, zone: i % 2 ? 'Thiès' : 'Dakar Centre' });
    await mk('supervisor', { name: 'Aïssatou Sup', email: 'aissatou@sup.test', status: 'suspended', zone: 'Thiès' });
    await mk('supervisor', { status: 'disabled' });
    await mk('investigator', { status: 'suspended' }); // ne compte pas
    const r = await list(admin, '?limit=5&offset=5&status=active&q=Actif');
    expect(r.body.data.items).toHaveLength(5);
    expect(r.body.data.total).toBe(12);
    expect(r.body.data.summary).toEqual({ total: 14, active: 12, suspended: 1, disabled: 1 });
    const names = async (qs: string) => (await list(admin, qs)).body.data.items.map((x: any) => x.full_name);
    expect(await names('?q=AISSATOU')).toEqual(['Aïssatou Sup']);
    expect(await names('?q=aissatou@')).toEqual(['Aïssatou Sup']);
    expect(await names(`?q=${encodeURIComponent('%')}`)).toEqual([]);
    expect(await names('?status=suspended')).toEqual(['Aïssatou Sup']);
    expect((await names(`?zone=${encodeURIComponent('Thiès')}&limit=50`)).length).toBe(7);
    expect((await list(admin)).body.data.zones).toEqual(['Dakar Centre', 'Thiès']);
    for (const qs of ['?status=x', '?limit=0', '?limit=500', '?offset=-1']) expect((await list(admin, qs)).status).toBe(400);
  });

  it('droits : sans jeton 401 ; superviseur et enquêteur 403 (liste, fiche, création, modification, statut)', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const inv = await mk('investigator');
    expect((await api().get(B)).status).toBe(401);
    for (const who of [sup, inv]) {
      expect((await list(who)).status).toBe(403);
      expect((await api().get(`${B}/${sup.id}`).set(H(who))).status).toBe(403);
      expect((await api().post(B).set(H(who)).send(NEW())).status).toBe(403);
      expect((await api().patch(`${B}/${sup.id}`).set(H(who)).send({ zone: 'X' })).status).toBe(403);
      expect((await api().post(`${B}/${sup.id}/status`).set(H(who)).send({ status: 'suspended' })).status).toBe(403);
    }
    expect((await list(admin)).status).toBe(200);
  });
});

describe('POST /survey/supervisors : création', () => {
  it('crée un superviseur : rôle imposé, aucun superviseur rattaché, mot de passe à changer, aucun hash exposé, audit', async () => {
    const admin = await mk('survey_admin');
    const r = await api().post(B).set(H(admin)).send(NEW({ zone: 'Dakar Centre' }));
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ email: 'nouveau@sup.test', full_name: 'Mouhamed Sarr', role: 'supervisor', status: 'active', zone: 'Dakar Centre', supervisor_id: null, must_change_password: true });
    expect(JSON.stringify(r.body)).not.toMatch(/password_hash|Provisoire-2026/);
    expect(await audit('account.created')).toHaveLength(1);
    expect((await audit('account.created'))[0]).toMatchObject({ actor_id: admin.id, actor_role: 'survey_admin', target_id: r.body.data.id, metadata: { role: 'supervisor' } });
    const login = await api().post('/api/v1/survey/auth/login').send({ email: 'nouveau@sup.test', password: 'Provisoire-2026' });
    expect(login.status).toBe(200);
    expect(login.body.data.account).toMatchObject({ role: 'supervisor', must_change_password: true });
    expect((await row(r.body.data.id)).password_hash).not.toBe('Provisoire-2026');
  });

  it('refuse un rôle, un statut ou un rattachement envoyés (400) : rien n’est créé', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    for (const extra of [{ role: 'survey_admin' }, { role: 'investigator' }, { role: 'supervisor' }, { status: 'disabled' }, { supervisor_id: sup.id }, { supervisor_id: null }]) {
      expect((await api().post(B).set(H(admin)).send(NEW(extra))).status).toBe(400);
    }
    expect((await pool.query(`SELECT COUNT(*)::int n FROM survey.accounts WHERE email = 'nouveau@sup.test'`)).rows[0].n).toBe(0);
  });

  it('e-mail déjà utilisé (casse ignorée, même par un autre rôle) : 409 ; mot de passe, e-mail, nom invalides : 400', async () => {
    const admin = await mk('survey_admin');
    await mk('supervisor', { email: 'deja@sup.test' });
    await mk('investigator', { email: 'inv@sup.test' });
    expect((await api().post(B).set(H(admin)).send(NEW({ email: 'DEJA@sup.test' }))).status).toBe(409);
    expect((await api().post(B).set(H(admin)).send(NEW({ email: 'inv@sup.test' }))).status).toBe(409);
    expect((await api().post(B).set(H(admin)).send(NEW({ password: 'court' }))).status).toBe(400);
    expect((await api().post(B).set(H(admin)).send(NEW({ password: 'é'.repeat(37) }))).status).toBe(400);
    expect((await api().post(B).set(H(admin)).send(NEW({ email: 'pas-un-email' }))).status).toBe(400);
    expect((await api().post(B).set(H(admin)).send(NEW({ full_name: 'A' }))).status).toBe(400);
    expect((await api().post(B).set(H(admin)).send({ email: 'x@sup.test', full_name: 'Sans mot de passe' })).status).toBe(400);
  });
});

describe('GET /survey/supervisors/:id : fiche et équipe', () => {
  it('renvoie la fiche et l’équipe rattachée (nom, zone, statut seulement) ; 404 si l’identifiant n’est pas celui d’un superviseur ; 400 si invalide', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor', { name: 'Mouhamed Sarr' });
    const other = await mk('supervisor');
    const a = await mk('investigator', { name: 'Awa Ndiaye', zone: 'Dakar Centre', supervisor_id: sup.id });
    await mk('investigator', { name: 'Fatou Sarr', zone: 'Saint-Louis', supervisor_id: sup.id, status: 'suspended' });
    await mk('investigator', { name: 'Autre Équipe', supervisor_id: other.id });
    await mk('investigator', { name: 'Sans Superviseur' });
    const r = await api().get(`${B}/${sup.id}`).set(H(admin));
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ id: sup.id, role: 'supervisor', team: { total: 2, active: 1, suspended: 1, disabled: 0, truncated: false } });
    expect(r.body.data.team.members).toEqual([
      { id: a.id, full_name: 'Awa Ndiaye', zone: 'Dakar Centre', status: 'active' },
      expect.objectContaining({ full_name: 'Fatou Sarr', zone: 'Saint-Louis', status: 'suspended' }),
    ]);
    expect(JSON.stringify(r.body)).not.toMatch(/password_hash|token_version|Autre Équipe|Sans Superviseur/);
    for (const m of r.body.data.team.members) expect(Object.keys(m).sort()).toEqual(['full_name', 'id', 'status', 'zone']);
    expect((await api().get(`${B}/${crypto.randomUUID()}`).set(H(admin))).status).toBe(404);
    expect((await api().get(`${B}/${a.id}`).set(H(admin))).status).toBe(404);
    expect((await api().get(`${B}/${admin.id}`).set(H(admin))).status).toBe(404);
    expect((await api().get(`${B}/pas-un-uuid`).set(H(admin))).status).toBe(400);
  });

  it('équipe vide : effectifs à 0 et liste vide ; équipe longue : liste tronquée mais effectif réel', async () => {
    const admin = await mk('survey_admin');
    const empty = await mk('supervisor');
    const e = (await api().get(`${B}/${empty.id}`).set(H(admin))).body.data;
    expect(e.team).toEqual({ total: 0, active: 0, suspended: 0, disabled: 0, members: [], truncated: false });
    const big = await mk('supervisor');
    await pool.query(
      `INSERT INTO survey.accounts (email, full_name, password_hash, role, supervisor_id)
       SELECT 'eq' || g || '@sup.test', 'Membre ' || lpad(g::text, 3, '0'), 'x', 'investigator', $1 FROM generate_series(1, 53) g`,
      [big.id]
    );
    const b = (await api().get(`${B}/${big.id}`).set(H(admin))).body.data;
    expect(b.team.total).toBe(53);
    expect(b.team.members).toHaveLength(50);
    expect(b.team.truncated).toBe(true);
  });
});

describe('PATCH /survey/supervisors/:id : modification', () => {
  it('modifie nom, e-mail et zone ; audit des champs ; sessions et équipe non touchées', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor', { name: 'Ancien Nom', zone: 'Thiès' });
    const inv = await mk('investigator', { supervisor_id: sup.id });
    const before = await teamSnapshot();
    const r = await api().patch(`${B}/${sup.id}`).set(H(admin)).send({ full_name: 'Nouveau Nom', email: 'Nouveau.Mail@Sup.Test', zone: 'Dakar Centre' });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ full_name: 'Nouveau Nom', email: 'nouveau.mail@sup.test', zone: 'Dakar Centre', role: 'supervisor', status: 'active', team: { total: 1 } });
    const a = (await audit()).find((x) => x.target_id === sup.id)!;
    expect(a.metadata.fields.sort()).toEqual(['email', 'full_name', 'zone']);
    expect(await teamSnapshot()).toBe(before);
    expect((await api().get('/api/v1/survey/responses').set(H(sup))).status).toBe(200);
    expect(inv.id).toBeDefined();
  });

  it('vide la zone ; refuse rôle, statut, rattachement, téléphone (400) ; corps vide ou invalide (400) ; e-mail pris (409)', async () => {
    const admin = await mk('survey_admin');
    const other = await mk('supervisor', { email: 'pris@sup.test' });
    const sup = await mk('supervisor', { name: 'Intact', zone: 'Thiès', email: 'moi@sup.test' });
    expect((await api().patch(`${B}/${sup.id}`).set(H(admin)).send({ zone: '  ' })).body.data.zone).toBeNull();
    for (const extra of [{ role: 'investigator' }, { role: 'survey_admin' }, { role: 'supervisor' }, { status: 'suspended' }, { phone: '000' }, { supervisor_id: other.id }, { supervisor_id: null }]) {
      expect((await api().patch(`${B}/${sup.id}`).set(H(admin)).send({ full_name: 'Modifié', ...extra })).status).toBe(400);
    }
    const a = await row(sup.id);
    expect(a).toMatchObject({ role: 'supervisor', status: 'active', full_name: 'Intact', supervisor_id: null });
    expect((await api().patch(`${B}/${sup.id}`).set(H(admin)).send({})).status).toBe(400);
    expect((await api().patch(`${B}/${sup.id}`).set(H(admin)).send({ email: 'pas-un-email' })).status).toBe(400);
    expect((await api().patch(`${B}/${sup.id}`).set(H(admin)).send({ email: 'PRIS@sup.test' })).status).toBe(409);
    expect((await api().patch(`${B}/${sup.id}`).set(H(admin)).send({ email: 'MOI@sup.test' })).status).toBe(200);
    expect((await row(other.id)).email).toBe('pris@sup.test');
  });

  it('cible qui n’est pas un superviseur (enquêteur, administrateur) : 404, aucune modification', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator', { name: 'Enq' });
    expect((await api().patch(`${B}/${inv.id}`).set(H(admin)).send({ full_name: 'Piraté' })).status).toBe(404);
    expect((await api().patch(`${B}/${admin.id}`).set(H(admin)).send({ full_name: 'Piraté' })).status).toBe(404);
    expect((await row(inv.id)).full_name).toBe('Enq');
    expect((await api().patch(`${B}/${crypto.randomUUID()}`).set(H(admin)).send({ zone: 'X' })).status).toBe(404);
  });
});

describe('POST /survey/supervisors/:id/status : suspension et réactivation', () => {
  it('suspend (sessions du superviseur coupées, connexion refusée) puis réactive ; audit de/vers ; L’ÉQUIPE EST INCHANGÉE (statuts, rattachements, sessions)', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor', { name: 'Chef' });
    const i1 = await mk('investigator', { supervisor_id: sup.id });
    const i2 = await mk('investigator', { supervisor_id: sup.id, status: 'suspended' });
    await mk('investigator', { supervisor_id: sup.id, status: 'disabled' });
    const outside = await mk('investigator');
    const before = await teamSnapshot();
    expect((await api().get('/api/v1/survey/responses').set(H(sup))).status).toBe(200);

    const s = await api().post(`${B}/${sup.id}/status`).set(H(admin)).send({ status: 'suspended' });
    expect(s.status).toBe(200);
    expect(s.body.data.status).toBe('suspended');
    expect(s.body.data.team).toMatchObject({ total: 3, active: 1, suspended: 1, disabled: 1 });
    expect(await teamSnapshot()).toBe(before);
    expect((await api().get('/api/v1/survey/responses').set(H(sup))).status).toBe(401);
    expect((await api().post('/api/v1/survey/auth/login').send({ email: sup.email, password: PW })).status).toBe(403);
    // Les enquêteurs rattachés continuent de travailler : leurs sessions ne sont pas coupées.
    expect((await api().get('/api/v1/survey/responses').set(H(i1))).status).toBe(200);
    expect((await api().get('/api/v1/survey/responses').set(H(outside))).status).toBe(200);
    expect((await row(i1.id)).supervisor_id).toBe(sup.id);
    expect((await row(i2.id)).supervisor_id).toBe(sup.id);

    const r = await api().post(`${B}/${sup.id}/status`).set(H(admin)).send({ status: 'active' });
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('active');
    expect(await teamSnapshot()).toBe(before);
    expect((await api().post('/api/v1/survey/auth/login').send({ email: sup.email, password: PW })).status).toBe(200);
    const a = (await audit()).filter((x) => x.target_id === sup.id);
    expect(a.map((x) => x.metadata)).toEqual([{ fields: ['status'], from: 'active', to: 'suspended' }, { fields: ['status'], from: 'suspended', to: 'active' }]);
    expect(a[0]).toMatchObject({ actor_id: admin.id, actor_role: 'survey_admin' });
  });

  it('un superviseur désactivé n’est jamais réactivé ni suspendu ici ; statut identique : 409 ; valeur invalide : 400 ; non-superviseur : 404', async () => {
    const admin = await mk('survey_admin');
    const off = await mk('supervisor', { status: 'disabled' });
    for (const status of ['active', 'suspended']) {
      const r = await api().post(`${B}/${off.id}/status`).set(H(admin)).send({ status });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('ACCOUNT_DISABLED');
    }
    expect((await row(off.id)).status).toBe('disabled');
    const sup = await mk('supervisor');
    expect((await api().post(`${B}/${sup.id}/status`).set(H(admin)).send({ status: 'active' })).status).toBe(409);
    for (const status of ['disabled', 'x', undefined]) expect((await api().post(`${B}/${sup.id}/status`).set(H(admin)).send({ status })).status).toBe(400);
    const inv = await mk('investigator');
    expect((await api().post(`${B}/${inv.id}/status`).set(H(admin)).send({ status: 'suspended' })).status).toBe(404);
    expect((await row(inv.id)).status).toBe('active');
    expect((await api().post(`${B}/${admin.id}/status`).set(H(admin)).send({ status: 'suspended' })).status).toBe(404);
    expect(await audit()).toHaveLength(0);
  });
});

describe('POST /survey/accounts/:id/reset-password : contrat existant, utilisé par la fiche superviseur', () => {
  it('l’administrateur fournit le mot de passe ; changement exigé, sessions coupées, audit sans secret ; équipe inchangée', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    await mk('investigator', { supervisor_id: sup.id });
    const before = await teamSnapshot();
    const r = await api().post(`/api/v1/survey/accounts/${sup.id}/reset-password`).set(H(admin)).send({ password: 'Nouveau-Provisoire-1' });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toMatch(/Nouveau-Provisoire-1|password_hash/);
    expect((await row(sup.id)).must_change_password).toBe(true);
    expect((await api().get('/api/v1/survey/responses').set(H(sup))).status).toBe(401);
    expect((await api().post('/api/v1/survey/auth/login').send({ email: sup.email, password: PW })).status).toBe(401);
    const login = await api().post('/api/v1/survey/auth/login').send({ email: sup.email, password: 'Nouveau-Provisoire-1' });
    expect(login.status).toBe(200);
    expect(login.body.data.account).toMatchObject({ role: 'supervisor', must_change_password: true });
    const a = (await audit('account.password_reset'))[0];
    expect(a).toMatchObject({ actor_id: admin.id, target_id: sup.id });
    expect(JSON.stringify(a.metadata)).not.toMatch(/Nouveau-Provisoire-1/);
    expect(await teamSnapshot()).toBe(before);
    expect((await api().post(`/api/v1/survey/accounts/${sup.id}/reset-password`).set(H(admin)).send({ password: 'court' })).status).toBe(400);
  });
});

describe('non-régression : les écrans enquêteurs et superviseurs sont séparés', () => {
  it('un superviseur est introuvable par les routes enquêteurs et un enquêteur par les routes superviseurs ; la liste enquêteurs ne contient jamais de superviseur', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const inv = await mk('investigator', { supervisor_id: sup.id });
    expect((await api().get(`/api/v1/survey/investigators/${sup.id}`).set(H(admin))).status).toBe(404);
    expect((await api().get(`${B}/${inv.id}`).set(H(admin))).status).toBe(404);
    const invList = (await api().get('/api/v1/survey/investigators').set(H(admin))).body.data;
    expect(invList.items.map((x: any) => x.id)).toEqual([inv.id]);
    expect(invList.summary.total).toBe(1);
    expect((await list(admin)).body.data.items.map((x: any) => x.id)).toEqual([sup.id]);
  });
});
