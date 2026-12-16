import fs from 'fs';
import os from 'os';
import path from 'path';
import { Client } from 'pg';
import crypto from 'crypto';
import { createAccount } from '../../src/survey/accounts.service';
import { eraseByReference, eraseByResponseId, findCandidates, ledgerEntryOf, replayErasures } from '../../src/survey/erasure';
import { FileLedger } from '../../src/survey/erasureLedger';
import { ErasureKeyError, loadErasureKeyring, requireErasureKeyring } from '../../src/survey/erasureKeys';
import { QUESTIONNAIRE_V1 } from '../../src/survey/questionnaire/seed';
import { adminPool, api, closeAll, erasureOperatorUrl, resetData, resetSurveyDatabase, seed } from './harness';

/** Suppression contrôlée des données d'un répondant, clé indépendante et versionnée, registre externe. Données SYNTHÉTIQUES, base jetable de CI uniquement. */
const PW = 'Survey-Passw0rd!x';
const P = '/api/v1/survey';
let q: any;
let token = '';

beforeAll(async () => {
  await resetSurveyDatabase();
  q = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'survey-conformance.json'), 'utf8')).base;
});
beforeEach(async () => {
  process.env.SURVEY_ERASURE_HMAC_KEY = 'erasure-integration-test-key-0123456789abcdef-1';
  process.env.SURVEY_ERASURE_HMAC_KEY_VERSION = '1';
  delete process.env.SURVEY_ERASURE_HMAC_KEYS_RETIRED;
  await resetData();
  await adminPool().query('TRUNCATE survey.questionnaires, survey.campaigns CASCADE');
  await seed();
  const a = await createAccount({ email: 'enq@survey.test', full_name: 'Enq', role: 'investigator', password: PW }, null);
  await adminPool().query('UPDATE survey.accounts SET must_change_password = FALSE WHERE id = $1', [a.id]);
  await adminPool().query(`INSERT INTO survey.campaign_assignments (campaign_id, investigator_id) SELECT id, $1 FROM survey.campaigns WHERE status = 'active'`, [a.id]);
  token = (await api().post(`${P}/auth/login`).send({ email: 'enq@survey.test', password: PW })).body.data.token;
});
afterAll(closeAll);

async function submit(firstName: string, lastName = 'Diop') {
  const act = (await api().get(`${P}/questionnaires/active`).set({ Authorization: `Bearer ${token}` })).body.data;
  const r = await api().post(`${P}/responses`).set({ Authorization: `Bearer ${token}` }).send({
    client_uuid: crypto.randomUUID(), erasure_reference: (() => { const h = crypto.randomBytes(16).toString('hex'); return `v${process.env.SURVEY_ERASURE_HMAC_KEY_VERSION || '1'}-${h.match(/.{4}/g)!.join('-')}`; })(),
    questionnaire_id: act.id, consent_given: true, consent_text_version: QUESTIONNAIRE_V1.consent.version,
    respondent: { ...q.respondent, first_name: firstName, last_name: lastName }, answers: q.answers, contact: q.contact,
  });
  expect(r.status).toBe(201);
  return r.body.data as { id: string; erasure_reference: string };
}
const rows = async (sql: string, p: unknown[] = []) => (await adminPool().query(sql, p)).rows;
async function asErasure<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: erasureOperatorUrl() });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}
const tmpLedger = () => new FileLedger(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'survey-erasure-')), 'ledger.jsonl'));

describe('référence d\'effacement versionnée', () => {
  it('128 bits aléatoires, version de clé dans la référence et en base, remise une fois, stockée uniquement sous forme de HMAC', async () => {
    const a = await submit('Awa');
    const b = await submit('Bineta');
    expect(a.erasure_reference).toMatch(/^v1-([0-9a-f]{4}-){7}[0-9a-f]{4}$/);
    expect(a.erasure_reference).not.toBe(b.erasure_reference);
    const stored = await rows('SELECT erasure_ref_hmac, erasure_key_version FROM survey.responses WHERE id = $1', [a.id]);
    expect(stored[0].erasure_ref_hmac).toHaveLength(32);
    expect(stored[0].erasure_key_version).toBe(1);
    const flat = a.erasure_reference.replace(/^v1-/, '').replace(/-/g, '');
    for (const t of ['responses', 'answers', 'respondent_identity', 'respondent_contacts', 'audit_log']) {
      const dump = JSON.stringify(await rows(`SELECT * FROM survey.${t}`)).toLowerCase();
      expect(dump).not.toContain(a.erasure_reference);
      expect(dump).not.toContain(flat);
    }
    const list = await api().get(`${P}/responses`).set({ Authorization: `Bearer ${token}` });
    expect(JSON.stringify(list.body)).not.toMatch(/erasure/);
  });

  it('sans clé d\'effacement, aucun entretien n\'est enregistré (503 générique) ; la clé est indépendante du secret des jetons', async () => {
    delete process.env.SURVEY_ERASURE_HMAC_KEY;
    const active = await api().get(`${P}/questionnaires/active`).set({ Authorization: `Bearer ${token}` });
    expect(active.status).toBe(503);
    expect(JSON.stringify(active.body)).not.toMatch(/ERASURE|key|secret/i);
    expect((await rows('SELECT count(*)::int n FROM survey.responses'))[0].n).toBe(0);
    expect(() => loadErasureKeyring({ ...process.env, SURVEY_ERASURE_HMAC_KEY: process.env.SURVEY_JWT_SECRET } as NodeJS.ProcessEnv)).toThrow(ErasureKeyError);
  });

  it('la rotation du secret des jetons n\'invalide aucune référence : les références restent résolubles', async () => {
    const a = await submit('Awa');
    const saved = process.env.SURVEY_JWT_SECRET;
    process.env.SURVEY_JWT_SECRET = 'rotated-jwt-secret-0123456789abcdef-0123456789';
    try {
      const out = await asErasure((c) => eraseByReference(c, a.erasure_reference, requireErasureKeyring()));
      expect(out.outcome).toBe('erased');
    } finally {
      process.env.SURVEY_JWT_SECRET = saved;
    }
  });

  it('rotation de la clé d\'effacement : une référence de version 1 reste utilisable avec la clé 1 conservée ; sans elle, rien n\'est supprimé', async () => {
    const a = await submit('Awa');
    process.env.SURVEY_ERASURE_HMAC_KEY = 'erasure-integration-test-key-0123456789abcdef-2';
    process.env.SURVEY_ERASURE_HMAC_KEY_VERSION = '2';
    const b = await submit('Bineta');
    expect(b.erasure_reference).toMatch(/^v2-/);
    expect((await rows('SELECT erasure_key_version v FROM survey.responses WHERE id = $1', [b.id]))[0].v).toBe(2);
    // Sans la clé 1 : échec explicite, aucune suppression.
    await expect(asErasure((c) => eraseByReference(c, a.erasure_reference, requireErasureKeyring()))).rejects.toThrow(/no erasure key for version 1/);
    expect((await rows('SELECT 1 FROM survey.responses WHERE id = $1', [a.id])).length).toBe(1);
    // Avec la clé 1 conservée parmi les clés retirées : la référence émise avant la rotation fonctionne.
    process.env.SURVEY_ERASURE_HMAC_KEYS_RETIRED = JSON.stringify({ 1: 'erasure-integration-test-key-0123456789abcdef-1' });
    const out = await asErasure((c) => eraseByReference(c, a.erasure_reference, requireErasureKeyring()));
    expect(out).toMatchObject({ outcome: 'erased', keyVersion: 1 });
    expect((await rows('SELECT 1 FROM survey.responses WHERE id = $1', [b.id])).length).toBe(1);
  });
});

describe('effacement', () => {
  it('supprime la réponse, les réponses aux questions, l\'identité et le contact, sans toucher aux autres répondants ; les compteurs suivent les entretiens conservés', async () => {
    const a = await submit('Awa');
    const b = await submit('Bineta');
    for (const id of [a.id, b.id]) await adminPool().query(`INSERT INTO survey.respondent_contacts (response_id, contact_kind, contact_value) VALUES ($1, 'other', 'contact-synthetique')`, [id]);
    const out = await asErasure((c) => eraseByReference(c, a.erasure_reference.toUpperCase().replace(/-/g, ' '), requireErasureKeyring()));
    expect(out.outcome).toBe('erased');
    expect(out.rowsRemoved).toBeGreaterThanOrEqual(3);
    for (const t of ['responses', 'answers', 'respondent_identity', 'respondent_contacts']) {
      const col = t === 'responses' ? 'id' : 'response_id';
      expect(await rows(`SELECT 1 FROM survey.${t} WHERE ${col} = $1`, [a.id])).toEqual([]);
      expect((await rows(`SELECT 1 FROM survey.${t} WHERE ${col} = $1`, [b.id])).length).toBeGreaterThan(0);
    }
    expect(JSON.stringify(await rows('SELECT * FROM survey.respondent_identity'))).not.toContain('Awa');
    const list = await api().get(`${P}/responses`).set({ Authorization: `Bearer ${token}` });
    expect(list.body.meta).toMatchObject({ total: 1 });
    expect(await rows('SELECT 1 FROM survey.responses WHERE erasure_ref_hmac IS NULL')).toEqual([]); // aucune ligne fantôme
  });

  it('phase 3 : les revues de qualité d\'une réponse effacée disparaissent avec elle (aucun motif ni identifiant orphelin)', async () => {
    const a = await submit('Awa');
    const b = await submit('Bineta');
    const admin = (await rows(`INSERT INTO survey.accounts (email, full_name, password_hash, role) VALUES ('rev@survey.test', 'Rev', 'x', 'survey_admin') RETURNING id`))[0].id;
    for (const id of [a.id, b.id]) {
      await adminPool().query(`INSERT INTO survey.response_reviews (response_id, reviewer_id, decision, reason_code) VALUES ($1, NULL, 'flagged', 'too_fast')`, [id]);
      await adminPool().query(`INSERT INTO survey.response_reviews (response_id, reviewer_id, decision, reason_code) VALUES ($1, $2, 'rejected', 'other')`, [id, admin]);
    }
    const out = await asErasure((c) => eraseByReference(c, a.erasure_reference, requireErasureKeyring()));
    expect(out.outcome).toBe('erased');
    expect(await rows('SELECT 1 FROM survey.response_reviews WHERE response_id = $1', [a.id])).toEqual([]);
    expect((await rows('SELECT 1 FROM survey.response_reviews WHERE response_id = $1', [b.id])).length).toBeGreaterThanOrEqual(2); // + éventuel signalement automatique selon l'heure
  });

  it('registre et audit SANS donnée personnelle : HMAC, version de clé, identifiant d\'opération, issue', async () => {
    const a = await submit('Awa');
    await asErasure((c) => eraseByReference(c, a.erasure_reference, requireErasureKeyring()));
    const log = await rows('SELECT * FROM survey.erasure_log');
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ outcome: 'erased', key_version: 1 });
    expect(log[0].request_hmac).toHaveLength(32);
    expect(log[0].operation_id).toMatch(/^[0-9a-f-]{36}$/);
    const audit = await rows(`SELECT * FROM survey.audit_log WHERE action = 'respondent.erased'`);
    expect(audit[0]).toMatchObject({ actor_id: null, actor_role: 'erasure', target_type: 'erasure_log', target_id: String(log[0].operation_id), ip: null });
    const dump = JSON.stringify([log, audit]);
    for (const secret of [a.id, a.erasure_reference, 'Awa', 'enq@survey']) expect(dump).not.toContain(secret);
  });

  it('idempotente : une seconde demande identique ne supprime rien et ne duplique pas le registre ; une référence inconnue est consignée « not_found »', async () => {
    const a = await submit('Awa');
    await asErasure(async (c) => {
      await eraseByReference(c, a.erasure_reference, requireErasureKeyring());
      expect((await eraseByReference(c, a.erasure_reference, requireErasureKeyring())).outcome).toBe('erased');
      expect((await eraseByReference(c, 'v1-' + crypto.randomBytes(16).toString('hex'), requireErasureKeyring())).outcome).toBe('not_found');
    });
    const log = await rows('SELECT outcome FROM survey.erasure_log ORDER BY id');
    expect(log.map((l) => l.outcome)).toEqual(['erased', 'not_found']);
  });

  it('atomique : si l\'écriture du registre échoue, rien n\'est supprimé', async () => {
    const a = await submit('Awa');
    await adminPool().query('REVOKE INSERT ON survey.erasure_log FROM survey_erasure');
    try {
      await asErasure(async (c) => {
        await expect(eraseByReference(c, a.erasure_reference, requireErasureKeyring())).rejects.toMatchObject({ code: '42501' });
      });
    } finally {
      await adminPool().query('GRANT SELECT, INSERT ON survey.erasure_log TO survey_erasure');
    }
    expect((await rows('SELECT 1 FROM survey.responses WHERE id = $1', [a.id])).length).toBe(1);
    expect((await rows('SELECT 1 FROM survey.answers WHERE response_id = $1', [a.id])).length).toBeGreaterThan(0);
  });

  it('le processus HTTP (survey_app) ne peut rien supprimer, et le rôle d\'effacement n\'a aucun droit hors procédure', async () => {
    const a = await submit('Awa');
    const { getSurveyPool } = await import('../../src/survey/db');
    await expect(getSurveyPool().query('DELETE FROM survey.responses WHERE id = $1', [a.id])).rejects.toMatchObject({ code: '42501' });
    const has = async (priv: string, table: string) => (await rows(`SELECT has_table_privilege('survey_erasure', 'survey.' || $1, $2) AS ok`, [table, priv]))[0].ok;
    expect(await has('UPDATE', 'responses')).toBe(false);
    expect(await has('DELETE', 'accounts')).toBe(false);
    expect(await has('SELECT', 'rate_events')).toBe(false);
  });
});

describe('registre externe et rejeu après restauration', () => {
  it('l\'effacement alimente le registre ; le rejeu supprime ce qui réapparaît, sans doublon, de façon idempotente', async () => {
    const a = await submit('Awa');
    const b = await submit('Bineta');
    const ledger = tmpLedger();
    const out = await asErasure((c) => eraseByReference(c, a.erasure_reference, requireErasureKeyring()));
    expect(ledger.append(ledgerEntryOf(out))).toBe('written');
    expect(ledger.append(ledgerEntryOf(out))).toBe('written'); // même operation_id : rejeu idempotent
    expect(ledger.append({ ...ledgerEntryOf(out), operation_id: crypto.randomUUID() })).toBe('duplicate'); // autre operation_id pour le même HMAC
    // « Restauration d'une sauvegarde » : l'entretien d'Awa réapparaît avec la même empreinte.
    const hmac = Buffer.from(out.requestHmacHex, 'hex');
    await adminPool().query(
      `INSERT INTO survey.responses (client_uuid, campaign_id, questionnaire_id, questionnaire_version, investigator_id, status, consent_given, consent_text_version, submitted_at, erasure_ref_hmac, erasure_key_version)
       SELECT gen_random_uuid(), campaign_id, questionnaire_id, questionnaire_version, investigator_id, 'submitted', true, consent_text_version, now(), $1, 1 FROM survey.responses WHERE id = $2`,
      [hmac, b.id]
    );
    expect((await rows('SELECT 1 FROM survey.responses WHERE erasure_ref_hmac = $1', [hmac])).length).toBe(1);
    const r1 = await asErasure((c) => replayErasures(c, ledger.read()));
    expect(r1[0].outcome).toBe('erased');
    expect(await rows('SELECT 1 FROM survey.responses WHERE erasure_ref_hmac = $1', [hmac])).toEqual([]);
    expect((await rows('SELECT 1 FROM survey.responses WHERE id = $1', [b.id])).length).toBe(1); // l'autre répondant est intact
    const r2 = await asErasure((c) => replayErasures(c, [...ledger.read(), ...ledger.read()]));
    expect(r2).toHaveLength(1);
    expect(r2[0].outcome).toBe('erased');
    expect((await rows('SELECT count(*)::int n FROM survey.erasure_log'))[0].n).toBe(1);
  });
});

describe('référence perdue : procédure administrative manuelle', () => {
  it('la recherche est bornée (période obligatoire), sans nom en sortie, et distingue aucune / une / plusieurs correspondances', async () => {
    const a = await submit('Awa', 'Diop');
    await submit('Awa', 'Diop');
    await submit('Bineta', 'Sow');
    const today = new Date().toISOString().slice(0, 10);
    const range = { from: today, to: today };
    const none = await asErasure((c) => findCandidates(c, { firstName: 'Zéro', lastName: 'Inconnu', ...range }));
    expect(none).toEqual([]);
    const many = await asErasure((c) => findCandidates(c, { firstName: 'AWA', lastName: 'diop', ...range }));
    expect(many).toHaveLength(2); // plusieurs correspondances : aucune suppression automatique
    const one = await asErasure((c) => findCandidates(c, { firstName: 'Bineta', lastName: 'Sow', ...range }));
    expect(one).toHaveLength(1);
    expect(Object.keys(one[0]).sort()).toEqual(['approx_zone', 'has_erasure_reference', 'investigator_id', 'response_id', 'submitted_on']);
    expect(JSON.stringify([none, many, one])).not.toMatch(/Bineta|Sow|Diop|Awa|contact|@/);
    // Sans période valide ou sans nom : refusé.
    await asErasure(async (c) => {
      await expect(findCandidates(c, { firstName: 'Awa', lastName: 'Diop', from: 'x', to: today })).rejects.toThrow(/date range/);
      await expect(findCandidates(c, { firstName: '', lastName: 'Diop', ...range })).rejects.toThrow(/required/);
      await expect(findCandidates(c, { firstName: 'Awa', lastName: 'Diop', from: today, to: '2000-01-01' })).rejects.toThrow(/date range/);
    });
    // Hors période : aucune correspondance.
    expect(await asErasure((c) => findCandidates(c, { firstName: 'Awa', lastName: 'Diop', from: '2001-01-01', to: '2001-01-02' }))).toEqual([]);
    expect(a.id).toBeTruthy();
  });

  it('après vérification, l\'effacement par identifiant d\'entretien supprime UN seul entretien, alimente le registre, et n\'affecte pas l\'homonyme', async () => {
    const a = await submit('Awa', 'Diop');
    const twin = await submit('Awa', 'Diop');
    const ledger = tmpLedger();
    const out = await asErasure((c) => eraseByResponseId(c, a.id));
    expect(out.outcome).toBe('erased');
    expect(ledger.append(ledgerEntryOf(out))).toBe('written');
    expect(await rows('SELECT 1 FROM survey.responses WHERE id = $1', [a.id])).toEqual([]);
    expect((await rows('SELECT 1 FROM survey.responses WHERE id = $1', [twin.id])).length).toBe(1);
    expect((await rows('SELECT 1 FROM survey.respondent_identity WHERE response_id = $1', [twin.id])).length).toBe(1);
    expect(ledger.read()[0]).toMatchObject({ outcome: 'erased', key_version: 1 });
    // Un identifiant inconnu ne supprime rien.
    expect((await asErasure((c) => eraseByResponseId(c, crypto.randomUUID()))).outcome).toBe('not_found');
  });
});
