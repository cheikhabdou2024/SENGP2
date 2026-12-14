import fs from 'fs';
import path from 'path';
import { Client } from 'pg';
import crypto from 'crypto';
import { createAccount } from '../../src/survey/accounts.service';
import { eraseByReference, replayErasures } from '../../src/survey/erasure';
import { QUESTIONNAIRE_V1 } from '../../src/survey/questionnaire/seed';
import { adminPool, api, closeAll, migratorUrl, resetData, resetSurveyDatabase, seed, SURVEY_SECRET } from './harness';

/** Suppression contrôlée des données d'un répondant. Données SYNTHÉTIQUES, base jetable de CI uniquement. */
const PW = 'Survey-Passw0rd!x';
const P = '/api/v1/survey';
let q: any;
let token = '';

beforeAll(async () => {
  await resetSurveyDatabase();
  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'survey-conformance.json'), 'utf8'));
  q = fx.base;
});
beforeEach(async () => {
  await resetData();
  await adminPool().query('TRUNCATE survey.questionnaires, survey.campaigns CASCADE');
  await seed();
  const a = await createAccount({ email: 'enq@survey.test', full_name: 'Enq', role: 'investigator', password: PW }, null);
  await adminPool().query('UPDATE survey.accounts SET must_change_password = FALSE WHERE id = $1', [a.id]);
  token = (await api().post(`${P}/auth/login`).send({ email: 'enq@survey.test', password: PW })).body.data.token;
});
afterAll(closeAll);

async function submit(firstName: string) {
  const act = (await api().get(`${P}/questionnaires/active`).set({ Authorization: `Bearer ${token}` })).body.data;
  const r = await api().post(`${P}/responses`).set({ Authorization: `Bearer ${token}` }).send({
    questionnaire_id: act.id, consent_given: true, consent_text_version: QUESTIONNAIRE_V1.consent.version,
    respondent: { ...q.respondent, first_name: firstName }, answers: q.answers, contact: q.contact,
  });
  expect(r.status).toBe(201);
  return r.body.data as { id: string; erasure_reference: string };
}

const rows = async (sql: string, p: unknown[] = []) => (await adminPool().query(sql, p)).rows;

describe('référence d\'effacement', () => {
  it('128 bits aléatoires, remise une seule fois, stockée uniquement sous forme de HMAC', async () => {
    const a = await submit('Awa');
    const b = await submit('Bineta');
    expect(a.erasure_reference).toMatch(/^([0-9a-f]{4}-){7}[0-9a-f]{4}$/);
    expect(a.erasure_reference).not.toBe(b.erasure_reference);
    const stored = await rows('SELECT erasure_ref_hmac FROM survey.responses WHERE id = $1', [a.id]);
    expect(stored[0].erasure_ref_hmac).toHaveLength(32);
    // Nulle part en clair : ni la référence, ni sa forme sans tirets, dans aucune table du schéma.
    const flat = a.erasure_reference.replace(/-/g, '');
    for (const t of ['responses', 'answers', 'respondent_identity', 'respondent_contacts', 'audit_log']) {
      const dump = JSON.stringify(await rows(`SELECT * FROM survey.${t}`)).toLowerCase();
      expect(dump).not.toContain(a.erasure_reference);
      expect(dump).not.toContain(flat);
    }
    // Une liste de réponses ne l'expose pas.
    const list = await api().get(`${P}/responses`).set({ Authorization: `Bearer ${token}` });
    expect(JSON.stringify(list.body)).not.toMatch(/erasure/);
  });
});

describe('effacement', () => {
  async function asErasure(fn: (c: Client) => Promise<void>) {
    const c = new Client({ connectionString: migratorUrl() });
    await c.connect();
    try {
      await fn(c);
    } finally {
      await c.end();
    }
  }

  it('supprime la réponse, les réponses aux questions, l\'identité et le contact, sans toucher aux autres répondants', async () => {
    const a = await submit('Awa');
    const b = await submit('Bineta');
    // Contact du répondant (table séparée) : présent pour les deux entretiens, par le compte de test.
    for (const id of [a.id, b.id]) await adminPool().query(`INSERT INTO survey.respondent_contacts (response_id, contact_kind, contact_value) VALUES ($1, 'other', 'contact-synthetique')`, [id]);
    let out: any;
    await asErasure(async (c) => {
      out = await eraseByReference(c, a.erasure_reference.toUpperCase().replace(/-/g, ' '), SURVEY_SECRET); // saisie tolérante
    });
    expect(out.outcome).toBe('erased');
    expect(out.rowsRemoved).toBeGreaterThanOrEqual(3);
    for (const t of ['responses', 'answers', 'respondent_identity', 'respondent_contacts']) {
      const col = t === 'responses' ? 'id' : 'response_id';
      expect(await rows(`SELECT 1 FROM survey.${t} WHERE ${col} = $1`, [a.id])).toEqual([]);
      expect((await rows(`SELECT 1 FROM survey.${t} WHERE ${col} = $1`, [b.id])).length).toBeGreaterThan(0);
    }
    expect(JSON.stringify(await rows('SELECT * FROM survey.respondent_identity'))).not.toContain('Awa');
  });

  it('registre et audit SANS donnée personnelle : seulement un HMAC, l\'issue et un identifiant de registre', async () => {
    const a = await submit('Awa');
    await asErasure(async (c) => void (await eraseByReference(c, a.erasure_reference, SURVEY_SECRET)));
    const log = await rows('SELECT * FROM survey.erasure_log');
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ outcome: 'erased' });
    expect(log[0].request_hmac).toHaveLength(32);
    const audit = await rows(`SELECT * FROM survey.audit_log WHERE action = 'respondent.erased'`);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_id: null, actor_role: 'erasure', target_type: 'erasure_log', target_id: String(log[0].id), ip: null });
    const dump = JSON.stringify([log, audit]);
    expect(dump).not.toContain(a.id); // ni l'identifiant de l'entretien
    expect(dump).not.toContain(a.erasure_reference);
    expect(dump).not.toMatch(/Awa|enq@survey|@/);
  });

  it('idempotente : une seconde demande identique ne supprime rien et ne duplique pas le registre ; une référence inconnue est consignée « not_found »', async () => {
    const a = await submit('Awa');
    await asErasure(async (c) => {
      await eraseByReference(c, a.erasure_reference, SURVEY_SECRET);
      const again = await eraseByReference(c, a.erasure_reference, SURVEY_SECRET);
      expect(again.outcome).toBe('not_found');
      const unknown = await eraseByReference(c, crypto.randomBytes(16).toString('hex'), SURVEY_SECRET);
      expect(unknown.outcome).toBe('not_found');
    });
    const log = await rows('SELECT outcome, rows_removed FROM survey.erasure_log ORDER BY id');
    expect(log).toHaveLength(2);
    expect(log[0].outcome).toBe('erased');
    expect(log[1].outcome).toBe('not_found');
  });

  it('atomique : si l\'écriture du registre échoue, rien n\'est supprimé', async () => {
    const a = await submit('Awa');
    await adminPool().query('REVOKE INSERT ON survey.erasure_log FROM survey_erasure');
    try {
      await asErasure(async (c) => {
        await expect(eraseByReference(c, a.erasure_reference, SURVEY_SECRET)).rejects.toMatchObject({ code: '42501' });
      });
    } finally {
      await adminPool().query('GRANT SELECT, INSERT ON survey.erasure_log TO survey_erasure');
    }
    expect((await rows('SELECT 1 FROM survey.responses WHERE id = $1', [a.id])).length).toBe(1);
    expect((await rows('SELECT 1 FROM survey.answers WHERE response_id = $1', [a.id])).length).toBeGreaterThan(0);
  });

  it('rejeu après restauration : les données qui reparaissent sont supprimées à partir des seuls HMAC du registre', async () => {
    const a = await submit('Awa');
    const b = await submit('Bineta');
    let hex = '';
    await asErasure(async (c) => void (hex = (await eraseByReference(c, a.erasure_reference, SURVEY_SECRET)).requestHmacHex));
    // « Restauration » : l'entretien d'Awa réapparaît (copie de sauvegarde).
    await adminPool().query(`TRUNCATE survey.responses CASCADE`);
    await submit('Awa-restauree'); // nouvel entretien indépendant
    const restored = await adminPool().query(
      `INSERT INTO survey.responses (client_uuid, campaign_id, questionnaire_id, questionnaire_version, investigator_id, status, consent_given, consent_text_version, submitted_at, erasure_ref_hmac)
       SELECT gen_random_uuid(), campaign_id, questionnaire_id, questionnaire_version, investigator_id, 'submitted', true, consent_text_version, now(), $1 FROM survey.responses LIMIT 1 RETURNING id`,
      [Buffer.from(hex, 'hex')]
    );
    expect(restored.rowCount).toBe(1);
    await asErasure(async (c) => {
      const r = await replayErasures(c, [hex]);
      expect(r[0].outcome).toBe('erased');
    });
    expect(await rows('SELECT 1 FROM survey.responses WHERE erasure_ref_hmac = $1', [Buffer.from(hex, 'hex')])).toEqual([]);
    expect(b.id).toBeTruthy();
  });

  it('le processus HTTP (survey_app) ne peut rien supprimer, et le rôle d\'effacement n\'a aucun droit en dehors de la procédure', async () => {
    const a = await submit('Awa');
    await expect(
      (async () => {
        const { getSurveyPool } = await import('../../src/survey/db');
        await getSurveyPool().query('DELETE FROM survey.responses WHERE id = $1', [a.id]);
      })()
    ).rejects.toMatchObject({ code: '42501' });
    const has = async (priv: string, table: string) => (await rows(`SELECT has_table_privilege('survey_erasure', 'survey.' || $1, $2) AS ok`, [table, priv]))[0].ok;
    expect(await has('UPDATE', 'responses')).toBe(false);
    expect(await has('DELETE', 'accounts')).toBe(false);
    expect(await has('SELECT', 'rate_events')).toBe(false);
  });
});
