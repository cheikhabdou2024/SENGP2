import crypto from 'crypto';
import pool from '../../src/config/database';
import { closeSurveyPool, getSurveyPool } from '../../src/survey/db';
import { runSurveyMigrations } from '../../src/survey/migrate';
import { createAccount } from '../../src/survey/accounts.service';
import { QUESTIONNAIRE_V1, seedQuestionnaire } from '../../src/survey/questionnaire/seed';
import { IDEMPOTENCY_PURGE_BATCH, IDEMPOTENCY_TTL_HOURS, campaignRequestHash, isIdempotencyKey } from '../../src/survey/campaigns.service';
import { SurveyRole } from '../../src/survey/permissions';
import { api, closeDatabase, resetData, setupDatabase } from './helpers';

/**
 * Idempotence de la création des campagnes (phase 4.1) : rejeu après réponse perdue, même clé avec un autre contenu, vrai conflit de
 * nom, portée par compte, requêtes simultanées, expiration et purge, atomicité (campagne + audit + résultat), migration 006.
 * Base PostgreSQL de test jetable uniquement (voir env.ts : le nom doit finir par `_test`).
 */
const APP_PASSWORD = 'survey-app-test-pw-9f2c';
const PW = 'Survey-Passw0rd!';
const B = '/api/v1/survey/campaigns';
let surveyUrl = '';
let seededQuestionnaireId = '';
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
const dropInjected = async () => {
  await pool.query('DROP TRIGGER IF EXISTS test_fail_audit ON survey.audit_log');
  await pool.query('DROP FUNCTION IF EXISTS survey.test_fail_audit()');
  await pool.query('DROP TRIGGER IF EXISTS test_fail_after_insert ON survey.campaigns');
  await pool.query('DROP FUNCTION IF EXISTS survey.test_fail_after_insert()');
  await pool.query('DROP TRIGGER IF EXISTS test_fail_key_final ON survey.idempotency_keys');
  await pool.query('DROP FUNCTION IF EXISTS survey.test_fail_key_final()');
};
beforeEach(async () => {
  await resetData();
  await dropInjected();
  await pool.query('TRUNCATE survey.accounts, survey.responses, survey.audit_log, survey.questionnaires, survey.campaigns, survey.idempotency_keys RESTART IDENTITY CASCADE');
  process.env.SURVEY_DATABASE_URL = surveyUrl;
  process.env.SURVEY_JWT_SECRET = 'survey-integration-test-secret-0123456789';
  seededQuestionnaireId = (await seedQuestionnaire(getSurveyPool())).questionnaireId;
  // L'amorçage crée une campagne : on la retire pour compter exactement les campagnes créées par les tests.
  await pool.query(`UPDATE survey.campaigns SET status = 'closed'`);
});
afterAll(async () => {
  await dropInjected().catch(() => undefined);
  await closeSurveyPool();
  await closeDatabase();
});

interface Login { id: string; token: string }
async function mk(role: SurveyRole): Promise<Login> {
  counter += 1;
  const email = `${role}${counter}@idem.test`;
  const a = await createAccount({ email, full_name: `Compte ${counter}`, role, password: PW }, null);
  await pool.query('UPDATE survey.accounts SET must_change_password = FALSE WHERE id = $1', [a.id]);
  const res = await api().post('/api/v1/survey/auth/login').send({ email, password: PW });
  return { id: a.id, token: res.body.data.token };
}
const H = (u: { token: string }, key?: string) => ({ Authorization: `Bearer ${u.token}`, ...(key !== undefined ? { 'Idempotency-Key': key } : {}) });
const uuid = () => crypto.randomUUID();
const body = (over: Record<string, unknown> = {}) => ({
  name: 'Collecte Dakar et régions', description: 'Évaluation des besoins', starts_on: '2027-03-01', ends_on: '2027-03-31',
  questionnaire_id: seededQuestionnaireId, target_interviews: 800, ...over,
});
const create = (u: Login, key?: string, over: Record<string, unknown> = {}) => api().post(B).set(H(u, key)).send(body(over));
const campaigns = async () => (await pool.query(`SELECT id, name, created_by FROM survey.campaigns WHERE status = 'draft' ORDER BY created_at`)).rows;
const audits = async () => (await pool.query(`SELECT actor_id, actor_role, target_id, metadata FROM survey.audit_log WHERE action = 'campaign.created' ORDER BY id`)).rows;
const keyRows = async () => (await pool.query(`SELECT * FROM survey.idempotency_keys ORDER BY created_at`)).rows;
const expireKey = (key: string) =>
  pool.query(`UPDATE survey.idempotency_keys SET created_at = NOW() - interval '80 hours', expires_at = NOW() - interval '8 hours' WHERE idem_key = $1`, [key]);

describe('même clé, même contenu : le résultat initial est restitué', () => {
  it('rejoue la réponse à l’identique (statut, corps exact, identifiant) sans seconde campagne ni seconde trace d’audit', async () => {
    const admin = await mk('survey_admin');
    const key = uuid();
    const first = await create(admin, key);
    expect(first.status).toBe(201);
    expect(first.headers['idempotency-replayed']).toBeUndefined();
    // Réponse perdue : le navigateur renvoie la même demande.
    const again = await create(admin, key);
    expect(again.status).toBe(201);
    expect(again.headers['idempotency-replayed']).toBe('true');
    expect(again.text).toBe(first.text); // corps identique, octet pour octet
    expect(again.body.data.id).toBe(first.body.data.id);
    const third = await create(admin, key);
    expect(third.text).toBe(first.text);
    expect(await campaigns()).toHaveLength(1);
    const a = await audits();
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ actor_id: admin.id, actor_role: 'survey_admin', target_id: first.body.data.id, metadata: { status: 'draft', questionnaire_id: seededQuestionnaireId, questionnaire_version: 1, target_interviews: 800 } });
  });

  it('forme de la réponse inchangée (201, message, données) et campagne toujours en brouillon créée par l’administrateur', async () => {
    const admin = await mk('survey_admin');
    const r = await create(admin, uuid());
    expect(r.body).toMatchObject({ success: true, message: 'Resource created successfully', data: { status: 'draft', name: 'Collecte Dakar et régions', questionnaire_version: 1, target_interviews: 800 } });
    expect((await campaigns())[0].created_by).toBe(admin.id);
  });

  it('enregistre la clé : compte, opération, empreinte SHA-256, résultat, campagne, échéance à 72 heures', async () => {
    const admin = await mk('survey_admin');
    const key = uuid();
    const r = await create(admin, key);
    const rows = await keyRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ account_id: admin.id, scope: 'campaign.create', idem_key: key, response_status: 201, resource_id: r.body.data.id });
    expect(Buffer.from(rows[0].request_hash)).toHaveLength(32);
    expect(JSON.stringify(rows[0].response_body)).toBe(JSON.stringify(r.body.data));
    const hours = (new Date(rows[0].expires_at).getTime() - new Date(rows[0].created_at).getTime()) / 3600000;
    expect(IDEMPOTENCY_TTL_HOURS).toBe(72);
    expect(hours).toBeGreaterThan(71.99);
    expect(hours).toBeLessThan(72.01);
    // Rien de personnel ni de secret : la réponse stockée est celle de la campagne (aucun entretien, aucun répondant).
    expect(JSON.stringify(rows[0])).not.toMatch(/password|respondent|token/i);
  });

  it('même intention, saisie équivalente après normalisation (espaces, description vide ou absente) : rejeu', async () => {
    const admin = await mk('survey_admin');
    const key = uuid();
    const first = await create(admin, key, { name: '  Collecte Dakar et régions  ', description: '   ' });
    const same = await create(admin, key, { name: 'Collecte Dakar et régions', description: null });
    const noDesc = await api().post(B).set(H(admin, key)).send({ name: 'Collecte Dakar et régions', starts_on: '2027-03-01', ends_on: '2027-03-31', questionnaire_id: seededQuestionnaireId, target_interviews: 800 });
    expect(first.status).toBe(201);
    expect(same.headers['idempotency-replayed']).toBe('true');
    expect(noDesc.headers['idempotency-replayed']).toBe('true');
    expect(await campaigns()).toHaveLength(1);
  });

  it('le résultat reste restitué même si le questionnaire a été retiré depuis (aucune revalidation d’un succès déjà acquis)', async () => {
    const admin = await mk('survey_admin');
    const key = uuid();
    const first = await create(admin, key);
    await pool.query(`UPDATE survey.questionnaires SET status = 'retired' WHERE id = $1`, [seededQuestionnaireId]);
    const again = await create(admin, key);
    expect(again.status).toBe(201);
    expect(again.text).toBe(first.text);
    // Une NOUVELLE intention, elle, est refusée : le questionnaire n'est plus publié.
    expect((await create(admin, uuid(), { name: 'Autre campagne' })).status).toBe(400);
  });

  it('si la campagne a été supprimée entre-temps, la clé disparaît avec elle : un nouvel essai crée une campagne, il ne restitue pas une campagne inexistante', async () => {
    const admin = await mk('survey_admin');
    const key = uuid();
    const first = await create(admin, key);
    expect((await api().delete(`${B}/${first.body.data.id}`).set(H(admin))).status).toBe(200);
    expect(await keyRows()).toHaveLength(0);
    const again = await create(admin, key);
    expect(again.status).toBe(201);
    expect(again.headers['idempotency-replayed']).toBeUndefined();
    expect(again.body.data.id).not.toBe(first.body.data.id);
  });
});

describe('même clé, contenu différent : 409 IDEMPOTENCY_KEY_REUSED', () => {
  it.each([
    ['nom', { name: 'Un autre nom' }],
    ['description', { description: 'Autre description' }],
    ['date de début', { starts_on: '2027-04-01', ends_on: '2027-04-30' }],
    ['date de fin', { ends_on: '2027-03-30' }],
    ['objectif', { target_interviews: 900 }],
    ['objectif absent', { target_interviews: null }],
    ['casse du nom', { name: 'COLLECTE DAKAR ET RÉGIONS' }],
  ])('refuse un changement de %s et ne modifie ni la campagne ni la clé', async (_label, over) => {
    const admin = await mk('survey_admin');
    const key = uuid();
    const first = await create(admin, key);
    const campaignBefore = JSON.stringify((await pool.query('SELECT * FROM survey.campaigns WHERE id = $1', [first.body.data.id])).rows);
    const keyBefore = JSON.stringify(await keyRows());
    const r = await create(admin, key, over as Record<string, unknown>);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(r.body.code).not.toBe('NAME_TAKEN');
    expect(await campaigns()).toHaveLength(1);
    expect(JSON.stringify((await pool.query('SELECT * FROM survey.campaigns WHERE id = $1', [first.body.data.id])).rows)).toBe(campaignBefore);
    expect(JSON.stringify(await keyRows())).toBe(keyBefore);
    expect(await audits()).toHaveLength(1);
    // La demande d'origine reste rejouable.
    expect((await create(admin, key)).text).toBe(first.text);
  });

  it('refuse un autre questionnaire avec la même clé', async () => {
    const admin = await mk('survey_admin');
    const key = uuid();
    await create(admin, key);
    const v2 = (await seedQuestionnaire(getSurveyPool(), { ...QUESTIONNAIRE_V1, version: 2 })).questionnaireId;
    const r = await create(admin, key, { questionnaire_id: v2 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});

describe('nouvelle clé, nom déjà utilisé : le vrai conflit de nom est conservé', () => {
  it('409 NAME_TAKEN, jamais converti en succès ; la clé du refus n’est pas consommée', async () => {
    const admin = await mk('survey_admin');
    await create(admin, uuid());
    const k2 = uuid();
    const r = await create(admin, k2);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('NAME_TAKEN');
    expect(await campaigns()).toHaveLength(1);
    expect((await keyRows()).map((x) => x.idem_key)).not.toContain(k2);
    // Avec la même clé et un autre nom, la demande aboutit : l'échec n'a rien réservé.
    const ok = await create(admin, k2, { name: 'Un nom libre' });
    expect(ok.status).toBe(201);
    expect(await campaigns()).toHaveLength(2);
  });

  it('un nom équivalent (casse, accents) avec une nouvelle clé reste refusé', async () => {
    const admin = await mk('survey_admin');
    await create(admin, uuid());
    const r = await create(admin, uuid(), { name: 'collecte dakar et regions' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('NAME_TAKEN');
  });

  it('sans clé : comportement d’origine (deux demandes identiques → 201 puis 409 NAME_TAKEN), audit dans la transaction', async () => {
    const admin = await mk('survey_admin');
    expect((await create(admin)).status).toBe(201);
    const r = await create(admin);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('NAME_TAKEN');
    expect(await keyRows()).toHaveLength(0);
    expect(await audits()).toHaveLength(1);
  });
});

describe('validation de l’en-tête Idempotency-Key', () => {
  it.each([
    ['texte libre', 'pas-une-cle'],
    ['UUID v1', '6ba7b810-9dad-11d1-80b4-00c04fd430c8'],
    ['sans tirets', '3f2b8c1e5d4a4b6f9a7e1c2d3e4f5a6b'],
    ['variante invalide', '3f2b8c1e-5d4a-4b6f-0a7e-1c2d3e4f5a6b'],
    ['vide', ''],
    // (les espaces en début et fin de valeur sont retirés par HTTP lui-même : seule une espace interne est observable)
    ['espace interne', '3f2b8c1e-5d4a-4b6f -9a7e-1c2d3e4f5a6b'],
    ['trop long', `${uuid()}${uuid()}`],
  ])('refuse une clé invalide (%s) : 400, aucune campagne', async (_label, key) => {
    const admin = await mk('survey_admin');
    const r = await create(admin, key);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('INVALID_IDEMPOTENCY_KEY');
    expect(await campaigns()).toHaveLength(0);
    expect(await keyRows()).toHaveLength(0);
  });

  it('accepte une clé en majuscules (même clé que sa forme minuscule)', async () => {
    const admin = await mk('survey_admin');
    const key = uuid();
    const first = await create(admin, key.toUpperCase());
    const again = await create(admin, key.toLowerCase());
    expect(first.status).toBe(201);
    expect(again.headers['idempotency-replayed']).toBe('true');
    expect(again.text).toBe(first.text);
  });

  it('fonctions pures : format UUID v4 et empreinte déterministe, normalisée, sensible à chaque champ', () => {
    expect(isIdempotencyKey(uuid())).toBe(true);
    expect(isIdempotencyKey('6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe(false);
    expect(isIdempotencyKey(undefined)).toBe(false);
    const f = { name: 'A', description: null, starts_on: '2027-01-01', ends_on: '2027-01-02', questionnaire_id: 'ABCDEF01-0000-4000-8000-000000000001', target_interviews: null };
    const h = campaignRequestHash(f);
    expect(h).toHaveLength(32);
    expect(campaignRequestHash({ ...f })).toEqual(h);
    expect(campaignRequestHash({ ...f, questionnaire_id: f.questionnaire_id.toLowerCase() })).toEqual(h);
    for (const over of [{ name: 'B' }, { description: 'x' }, { starts_on: '2027-01-03' }, { ends_on: '2027-01-03' }, { target_interviews: 1 }]) {
      expect(campaignRequestHash({ ...f, ...over }).equals(h)).toBe(false);
    }
  });
});

describe('portée : la clé appartient à l’administrateur qui l’a émise', () => {
  it('la même clé employée par un autre administrateur ne restitue jamais la campagne du premier', async () => {
    const a = await mk('survey_admin');
    const b = await mk('survey_admin');
    const key = uuid();
    const first = await create(a, key);
    const other = await create(b, key); // même clé, même contenu, autre compte : NAME_TAKEN, pas un rejeu
    expect(other.status).toBe(409);
    expect(other.body.code).toBe('NAME_TAKEN');
    const own = await create(b, key, { name: 'Campagne de B' });
    expect(own.status).toBe(201);
    expect(own.body.data.id).not.toBe(first.body.data.id);
    expect(await keyRows()).toHaveLength(2);
    expect((await create(a, key)).text).toBe(first.text);
  });

  it('superviseur et enquêteur : 403, aucune campagne, aucune clé', async () => {
    const sup = await mk('supervisor');
    const inv = await mk('investigator');
    expect((await create(sup, uuid())).status).toBe(403);
    expect((await create(inv, uuid())).status).toBe(403);
    expect((await api().post(B).send(body())).status).toBe(401);
    expect(await campaigns()).toHaveLength(0);
    expect(await keyRows()).toHaveLength(0);
  });
});

describe('requêtes simultanées', () => {
  it('10 requêtes avec la même clé et le même contenu : une seule campagne, une seule trace d’audit, 10 réponses identiques', async () => {
    const admin = await mk('survey_admin');
    const key = uuid();
    const rs = await Promise.all(Array.from({ length: 10 }, () => create(admin, key)));
    expect(rs.map((r) => r.status)).toEqual(Array(10).fill(201));
    expect(new Set(rs.map((r) => r.text)).size).toBe(1);
    expect(rs.filter((r) => r.headers['idempotency-replayed'] === 'true')).toHaveLength(9);
    expect(await campaigns()).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
    expect(await keyRows()).toHaveLength(1);
  });

  it('deux contenus différents avec la même clé en même temps : un succès, l’autre IDEMPOTENCY_KEY_REUSED, une seule campagne', async () => {
    const admin = await mk('survey_admin');
    const key = uuid();
    const [a, b] = await Promise.all([create(admin, key, { name: 'Contenu A' }), create(admin, key, { name: 'Contenu B' })]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await campaigns()).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
  });

  it('cinq clés différentes pour le même nom en même temps : une création, quatre NAME_TAKEN', async () => {
    const admin = await mk('survey_admin');
    const rs = await Promise.all(Array.from({ length: 5 }, () => create(admin, uuid())));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    const lost = rs.filter((r) => r.status === 409);
    expect(lost).toHaveLength(4);
    for (const r of lost) expect(r.body.code).toBe('NAME_TAKEN');
    expect(await campaigns()).toHaveLength(1);
    expect(await keyRows()).toHaveLength(1);
  });
});

describe('expiration et renouvellement', () => {
  it('clé expirée, même contenu : la campagne existe toujours, donc NAME_TAKEN ; la clé expirée n’est pas modifiée', async () => {
    const admin = await mk('survey_admin');
    const key = uuid();
    const first = await create(admin, key);
    await expireKey(key);
    const r = await create(admin, key);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('NAME_TAKEN');
    expect(await campaigns()).toHaveLength(1);
    expect((await keyRows())[0].resource_id).toBe(first.body.data.id);
  });

  it('clé expirée, nouveau contenu : la clé est renouvelée et une nouvelle campagne est créée ; l’ancienne reste intacte', async () => {
    const admin = await mk('survey_admin');
    const key = uuid();
    const first = await create(admin, key);
    await expireKey(key);
    const r = await create(admin, key, { name: 'Une nouvelle intention' });
    expect(r.status).toBe(201);
    expect(r.body.data.id).not.toBe(first.body.data.id);
    expect(await campaigns()).toHaveLength(2);
    const rows = await keyRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].resource_id).toBe(r.body.data.id);
    expect(new Date(rows[0].expires_at).getTime()).toBeGreaterThan(Date.now());
    expect((await create(admin, key, { name: 'Une nouvelle intention' })).text).toBe(r.text);
  });

  it('six requêtes simultanées réclament la même clé expirée : une seule campagne, une seule trace, résultats identiques', async () => {
    const admin = await mk('survey_admin');
    const key = uuid();
    await create(admin, key);
    await expireKey(key);
    const rs = await Promise.all(Array.from({ length: 6 }, () => create(admin, key, { name: 'Réclamation concurrente' })));
    expect(rs.map((r) => r.status)).toEqual(Array(6).fill(201));
    expect(new Set(rs.map((r) => r.text)).size).toBe(1);
    expect(await campaigns()).toHaveLength(2);
    expect(await audits()).toHaveLength(2);
  });

  it('purge opportuniste et bornée : au plus 20 entrées expirées supprimées par création ; clés valides et campagnes jamais touchées', async () => {
    const admin = await mk('survey_admin');
    const live = [uuid(), uuid()];
    await create(admin, live[0], { name: 'Campagne vivante 1' });
    await create(admin, live[1], { name: 'Campagne vivante 2' });
    const expiredWithCampaign = uuid();
    const c = await create(admin, expiredWithCampaign, { name: 'Campagne dont la clé expire' });
    await expireKey(expiredWithCampaign);
    await pool.query(
      `INSERT INTO survey.idempotency_keys (account_id, scope, idem_key, request_hash, created_at, expires_at)
       SELECT $1, 'campaign.create', gen_random_uuid(), decode(repeat('ab', 32), 'hex'), NOW() - interval '90 hours', NOW() - (g || ' hours')::interval
         FROM generate_series(10, 33) g`,
      [admin.id]
    );
    const expiredCount = async () => (await pool.query(`SELECT COUNT(*)::int n FROM survey.idempotency_keys WHERE expires_at < NOW()`)).rows[0].n as number;
    expect(await expiredCount()).toBe(25);
    expect(IDEMPOTENCY_PURGE_BATCH).toBe(20);
    await create(admin, uuid(), { name: 'Déclencheur de purge 1' });
    expect(await expiredCount()).toBe(5);
    await create(admin, uuid(), { name: 'Déclencheur de purge 2' });
    expect(await expiredCount()).toBe(0);
    const remaining = (await keyRows()).map((r) => r.idem_key);
    for (const k of live) expect(remaining).toContain(k);
    expect(remaining).not.toContain(expiredWithCampaign);
    // Purger une clé ne supprime jamais la campagne.
    expect((await campaigns()).map((x) => x.id)).toContain(c.body.data.id);
    expect(await campaigns()).toHaveLength(5);
  });

  it('une création sans clé ne purge rien (la purge est liée aux opérations idempotentes)', async () => {
    const admin = await mk('survey_admin');
    await pool.query(
      `INSERT INTO survey.idempotency_keys (account_id, scope, idem_key, request_hash, created_at, expires_at)
       VALUES ($1, 'campaign.create', gen_random_uuid(), decode(repeat('ab', 32), 'hex'), NOW() - interval '90 hours', NOW() - interval '10 hours')`,
      [admin.id]
    );
    expect((await create(admin)).status).toBe(201);
    expect((await keyRows())).toHaveLength(1);
  });
});

describe('atomicité : campagne, audit et résultat sont validés ensemble', () => {
  const injectAuditFailure = async () => {
    await pool.query(`CREATE FUNCTION survey.test_fail_audit() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'audit indisponible (test)'; END; $$ LANGUAGE plpgsql`);
    await pool.query(`CREATE TRIGGER test_fail_audit BEFORE INSERT ON survey.audit_log FOR EACH ROW WHEN (NEW.action = 'campaign.created') EXECUTE FUNCTION survey.test_fail_audit()`);
  };

  it('échec de l’audit : aucune campagne, aucune trace, aucune clé ; le même envoi réussit une fois l’audit rétabli', async () => {
    const admin = await mk('survey_admin');
    const key = uuid();
    await injectAuditFailure();
    const r = await create(admin, key);
    expect(r.status).toBe(500);
    expect(await campaigns()).toHaveLength(0);
    expect(await audits()).toHaveLength(0);
    expect(await keyRows()).toHaveLength(0);
    await dropInjected();
    const ok = await create(admin, key);
    expect(ok.status).toBe(201);
    expect(await campaigns()).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
    expect((await create(admin, key)).text).toBe(ok.text);
  });

  it('échec de l’audit sans clé : même garantie (l’audit n’est plus écrit après coup)', async () => {
    const admin = await mk('survey_admin');
    await injectAuditFailure();
    expect((await create(admin)).status).toBe(500);
    expect(await campaigns()).toHaveLength(0);
    expect(await audits()).toHaveLength(0);
  });

  it('échec juste après l’insertion de la campagne : tout est annulé, la clé n’est pas consommée', async () => {
    const admin = await mk('survey_admin');
    const key = uuid();
    await pool.query(`CREATE FUNCTION survey.test_fail_after_insert() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'échec simulé après insertion'; END; $$ LANGUAGE plpgsql`);
    await pool.query(`CREATE CONSTRAINT TRIGGER test_fail_after_insert AFTER INSERT ON survey.campaigns DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION survey.test_fail_after_insert()`);
    expect((await create(admin, key)).status).toBe(500);
    expect(await campaigns()).toHaveLength(0);
    expect(await audits()).toHaveLength(0);
    expect(await keyRows()).toHaveLength(0);
    await dropInjected();
    expect((await create(admin, key)).status).toBe(201);
  });

  it('échec de l’enregistrement du résultat idempotent : ni campagne ni audit ne subsistent', async () => {
    const admin = await mk('survey_admin');
    const key = uuid();
    await pool.query(`CREATE FUNCTION survey.test_fail_key_final() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'échec simulé du résultat'; END; $$ LANGUAGE plpgsql`);
    await pool.query(`CREATE TRIGGER test_fail_key_final BEFORE UPDATE ON survey.idempotency_keys FOR EACH ROW EXECUTE FUNCTION survey.test_fail_key_final()`);
    expect((await create(admin, key)).status).toBe(500);
    expect(await campaigns()).toHaveLength(0);
    expect(await audits()).toHaveLength(0);
    expect(await keyRows()).toHaveLength(0);
  });

  it('un refus de validation (version absente, dates, objectif) ne consomme pas la clé', async () => {
    const admin = await mk('survey_admin');
    const key = uuid();
    for (const over of [{ questionnaire_id: uuid() }, { ends_on: '2020-01-01' }, { target_interviews: 0 }]) {
      const r = await create(admin, key, over as Record<string, unknown>);
      expect(r.status).toBe(400);
    }
    expect(await keyRows()).toHaveLength(0);
    expect((await create(admin, key)).status).toBe(201);
  });
});

describe('migration 006 : schéma et contraintes', () => {
  it('est enregistrée, ne se réapplique pas, et crée la table avec la clé primaire (compte, opération, clé)', async () => {
    const adminUrl = process.env.TEST_DATABASE_URL as string;
    expect((await pool.query(`SELECT name FROM survey.schema_migrations WHERE name = '006_idempotency_keys.sql'`)).rowCount).toBe(1);
    expect((await runSurveyMigrations({ adminUrl, appPassword: APP_PASSWORD })).applied).toEqual([]);
    const cols = (await pool.query(`SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'survey' AND table_name = 'idempotency_keys' ORDER BY ordinal_position`)).rows;
    expect(cols.map((c) => [c.column_name, c.data_type, c.is_nullable])).toEqual([
      ['account_id', 'uuid', 'NO'], ['scope', 'character varying', 'NO'], ['idem_key', 'uuid', 'NO'], ['request_hash', 'bytea', 'NO'],
      ['response_status', 'smallint', 'YES'], ['response_body', 'json', 'YES'], ['resource_id', 'uuid', 'YES'],
      ['created_at', 'timestamp with time zone', 'NO'], ['expires_at', 'timestamp with time zone', 'NO'],
    ]);
    const pk = (await pool.query(`SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) WHERE i.indrelid = 'survey.idempotency_keys'::regclass AND i.indisprimary ORDER BY a.attnum`)).rows.map((r) => r.attname);
    expect(pk).toEqual(['account_id', 'scope', 'idem_key']);
  });

  it('les contraintes refusent une empreinte de mauvaise longueur, un résultat incomplet, une opération mal formée, un statut hors 2xx, une échéance antérieure', async () => {
    const admin = await mk('survey_admin');
    const ok = `decode(repeat('ab', 32), 'hex')`;
    const ins = (cols: string, vals: string) => pool.query(`INSERT INTO survey.idempotency_keys (account_id, scope, idem_key, request_hash, expires_at${cols}) VALUES ($1, ${vals})`, [admin.id]);
    await expect(ins('', `'campaign.create', gen_random_uuid(), decode('abcd', 'hex'), NOW() + interval '1 hour'`)).rejects.toMatchObject({ code: '23514' });
    await expect(ins('', `'Campagne', gen_random_uuid(), ${ok}, NOW() + interval '1 hour'`)).rejects.toMatchObject({ code: '23514' });
    await expect(ins('', `'campaign.create', gen_random_uuid(), ${ok}, NOW() - interval '1 hour'`)).rejects.toMatchObject({ code: '23514' });
    await expect(ins(', response_status', `'campaign.create', gen_random_uuid(), ${ok}, NOW() + interval '1 hour', 201`)).rejects.toMatchObject({ code: '23514' });
    await expect(ins(', response_status, response_body, resource_id', `'campaign.create', gen_random_uuid(), ${ok}, NOW() + interval '1 hour', 500, '{}'::json, NULL`)).rejects.toMatchObject({ code: '23514' });
    await expect(ins('', `'campaign.create', gen_random_uuid(), ${ok}, NOW() + interval '1 hour'`)).resolves.toBeDefined();
  });

  it('supprimer l’administrateur supprime ses clés ; une clé en double pour le même compte et la même opération est refusée', async () => {
    const admin = await mk('survey_admin');
    const key = uuid();
    await create(admin, key);
    await expect(
      pool.query(`INSERT INTO survey.idempotency_keys (account_id, scope, idem_key, request_hash, expires_at) VALUES ($1, 'campaign.create', $2, decode(repeat('ab', 32), 'hex'), NOW() + interval '1 hour')`, [admin.id, key])
    ).rejects.toMatchObject({ code: '23505' });
    await pool.query(`UPDATE survey.campaigns SET created_by = NULL`);
    await pool.query(`DELETE FROM survey.audit_log`).catch(() => undefined);
    await pool.query(`DELETE FROM survey.accounts WHERE id = $1`, [admin.id]).catch(() => undefined);
    expect((await keyRows()).filter((r) => r.account_id === admin.id)).toHaveLength(0);
  });

  it('le rôle applicatif lit et écrit la table (par l’API) sans accès à l’application principale', async () => {
    const admin = await mk('survey_admin');
    await create(admin, uuid());
    const survey = getSurveyPool();
    expect((await survey.query('SELECT COUNT(*)::int n FROM survey.idempotency_keys')).rows[0].n).toBe(1);
    await expect(survey.query('SELECT 1 FROM public.users LIMIT 1')).rejects.toMatchObject({ code: '42501' });
  });
});
