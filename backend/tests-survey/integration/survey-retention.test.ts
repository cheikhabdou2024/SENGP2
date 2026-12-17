import { Pool } from 'pg';
import { api, appUrl, closeAll, resetData, resetSurveyDatabase, seed } from './harness';
import { API, base, interviewBody, mk, restoreAppEnv, sAuth, sql } from './helpers';
import { overview, runPurge, runPurgeExclusive } from '../../src/survey/retention.service';

let questionnaireId = '';
let campaignId = '';

beforeAll(resetSurveyDatabase);
beforeEach(async () => {
  await resetData();
  restoreAppEnv();
  process.env.SURVEY_ODD_HOURS_CHECK = 'off';
  const s = await seed();
  questionnaireId = s.questionnaireId;
  campaignId = s.campaignId;
});
afterAll(async () => {
  delete process.env.SURVEY_ODD_HOURS_CHECK;
  await closeAll();
});

let seq = 0;
const submit = (u: { token: string }, over: Record<string, unknown> = {}) => {
  seq += 1;
  return api().post(`${API}/responses`).set(sAuth(u)).send(interviewBody(questionnaireId, {
    respondent: { first_name: `Prenom${seq}`, last_name: `Nom${seq}` },
    answers: { ...JSON.parse(JSON.stringify(base.answers)), q5: { selected: ['oui'] }, q6: { selected: ['souvent'] }, q7: { selected: ['documents', 'autre'], text: { autre: 'Médicaments' } }, q8: { selected: ['famille_amis'] }, q14: { selected: ['oui'] } },
    contact: `+22177${String(1000000 + seq)}`,
    started_at: new Date(Date.now() - 300_000).toISOString(),
    ...over,
  }));
};
const count = async (table: string, where = 'TRUE') => Number((await sql(`SELECT COUNT(*) AS n FROM survey.${table} WHERE ${where}`)).rows[0].n);

/** Remonte la date de clôture (le déclencheur l'interdit normalement : on le suspend le temps de l'écriture, comme le ferait une restauration d'archive). */
async function backdateClosure(id: string, interval: string) {
  await sql(`ALTER TABLE survey.campaigns DISABLE TRIGGER campaigns_closed_stamp`);
  try { await sql(`UPDATE survey.campaigns SET closed_at = NOW() - $2::interval WHERE id = $1`, [id, interval]); }
  finally { await sql(`ALTER TABLE survey.campaigns ENABLE TRIGGER campaigns_closed_stamp`); }
}

describe('date de clôture et durée de conservation', () => {
  it('la base pose la date à la clôture ; durée par défaut 24 mois ; ni plus courte, ni modifiable après clôture', async () => {
    const admin = await mk('survey_admin');
    expect((await sql(`SELECT closed_at, retention_months FROM survey.campaigns WHERE id = $1`, [campaignId])).rows[0]).toMatchObject({ closed_at: null, retention_months: 24 });
    const r = await api().post(`${API}/campaigns/${campaignId}/close`).set(sAuth(admin)).send({});
    expect(r.status).toBe(200);
    const row = (await sql(`SELECT closed_at, retention_months FROM survey.campaigns WHERE id = $1`, [campaignId])).rows[0];
    expect(row.closed_at).not.toBeNull();
    expect(row.retention_months).toBe(24);
    // Pas de modification de la date ni de la durée une fois la campagne close, même par SQL direct du rôle applicatif.
    const pool = new Pool({ connectionString: appUrl(), max: 1 });
    try {
      await pool.query(`UPDATE survey.campaigns SET closed_at = NOW() + interval '5 years' WHERE id = $1`, [campaignId]);
      expect((await sql(`SELECT closed_at FROM survey.campaigns WHERE id = $1`, [campaignId])).rows[0].closed_at).toEqual(row.closed_at);
      await expect(pool.query(`UPDATE survey.campaigns SET retention_months = 36 WHERE id = $1`, [campaignId])).rejects.toBeTruthy();
    } finally { await pool.end(); }
    await expect(sql(`UPDATE survey.campaigns SET retention_months = 12 WHERE id = $1`, [campaignId])).rejects.toBeTruthy();
  });
});

describe('purge de conservation', () => {
  it('supprime tout (réponses, identités, contacts, revues) des seules campagnes échues ; rien d\'autre ; idempotent ; trace sans donnée personnelle', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) { const r = await submit(inv); expect(r.status).toBe(201); ids.push(r.body.data.id); }
    expect(await count('responses')).toBe(3);
    expect(await count('respondent_identity')).toBe(3);
    expect(await count('respondent_contacts')).toBe(3);
    await sql(`INSERT INTO survey.response_reviews (response_id, reviewer_id, decision, reason_code) VALUES ($1, $2, 'valid', 'checked')`, [ids[0], admin.id]);
    expect(await count('response_reviews')).toBeGreaterThan(0);

    // Campagne active : jamais purgée, même appelée explicitement.
    expect(await runPurge()).toEqual({ responses: 0, housekeeping: 0 });
    expect(await count('responses')).toBe(3);

    // Close il y a 23 mois : conservée.
    await sql(`UPDATE survey.campaigns SET status = 'closed' WHERE id = $1`, [campaignId]);
    await backdateClosure(campaignId, '23 months');
    expect((await runPurge()).responses).toBe(0);
    expect(await count('responses')).toBe(3);

    // Close il y a 25 mois : supprimée entièrement.
    await backdateClosure(campaignId, '25 months');
    expect((await runPurge()).responses).toBe(3);
    for (const t of ['responses', 'answers', 'respondent_identity', 'respondent_contacts', 'response_reviews']) expect(await count(t)).toBe(0);
    // La campagne, ses comptes et son questionnaire restent.
    expect(await count('campaigns', `id = '${campaignId}'`)).toBe(1);
    expect(await count('questionnaires')).toBeGreaterThan(0);
    expect(await count('accounts')).toBeGreaterThan(0);

    // Idempotent ; trace unique, sans identifiant de répondant ni donnée personnelle.
    expect((await runPurge()).responses).toBe(0);
    const runs = (await sql(`SELECT campaign_id, responses_removed FROM survey.retention_runs`)).rows;
    expect(runs).toEqual([{ campaign_id: campaignId, responses_removed: 3 }]);
    const audit = (await sql(`SELECT actor_id, actor_role, target_type, target_id, metadata FROM survey.audit_log WHERE action = 'retention.purged'`)).rows;
    expect(audit).toEqual([{ actor_id: null, actor_role: 'retention', target_type: 'campaign', target_id: campaignId, metadata: { responses_removed: 3 } }]);
    const blob = JSON.stringify(audit) + JSON.stringify(runs);
    for (const id of ids) expect(blob).not.toContain(id);
    expect(blob).not.toMatch(/Prenom|Nom\d|\+22177/);
  });

  it('par lots : un lot borné ne supprime que le nombre demandé ; lot invalide refusé ; historique en ajout seul', async () => {
    const inv = await mk('investigator');
    for (let i = 0; i < 5; i++) expect((await submit(inv)).status).toBe(201);
    await sql(`UPDATE survey.campaigns SET status = 'closed' WHERE id = $1`, [campaignId]);
    await backdateClosure(campaignId, '30 months');
    const pool = new Pool({ connectionString: appUrl(), max: 1 });
    try {
      expect((await pool.query(`SELECT survey.retention_purge(2) AS n`)).rows[0].n).toBe(2);
      expect(await count('responses')).toBe(3);
      await expect(pool.query(`SELECT survey.retention_purge(0)`)).rejects.toBeTruthy();
      await expect(pool.query(`SELECT survey.retention_purge(100000)`)).rejects.toBeTruthy();
      // Le rôle applicatif ne peut ni écrire dans l'historique, ni le modifier, ni supprimer d'entretien directement.
      await expect(pool.query(`INSERT INTO survey.retention_runs (campaign_id, responses_removed) VALUES ($1, 1)`, [campaignId])).rejects.toBeTruthy();
      await expect(pool.query(`DELETE FROM survey.responses`)).rejects.toBeTruthy();
    } finally { await pool.end(); }
    await expect(sql(`UPDATE survey.retention_runs SET responses_removed = 9`)).rejects.toBeTruthy();
    await expect(sql(`DELETE FROM survey.retention_runs`)).rejects.toBeTruthy();
    expect((await runPurge()).responses).toBe(3);
    expect(await count('retention_runs')).toBe(2);
  });

  it('une seule instance purge à la fois (verrou) ; le ménage supprime les jetons et notifications anciens', async () => {
    const admin = await mk('survey_admin');
    const holder = new Pool({ connectionString: appUrl(), max: 1 });
    try {
      // L'identifiant de verrou est celui du service : une autre session le détient → ce passage est ignoré.
      await holder.query(`SELECT pg_advisory_lock(hashtextextended('survey:retention-job', 0))`);
      expect(await runPurgeExclusive()).toEqual({ ran: false, responses: 0, housekeeping: 0 });
      await holder.query(`SELECT pg_advisory_unlock(hashtextextended('survey:retention-job', 0))`);
    } finally { await holder.end(); }
    expect((await runPurgeExclusive()).ran).toBe(true);

    await sql(`INSERT INTO survey.notifications (account_id, kind, title, dedupe_key, read_at) VALUES ($1, 'assignment', 'vieille', 'old-1', NOW() - interval '200 days'), ($1, 'assignment', 'récente', 'new-1', NOW() - interval '2 days'), ($1, 'assignment', 'non lue', 'unread-1', NULL)`, [admin.id]);
    await sql(`INSERT INTO survey.account_tokens (account_id, purpose, token_hash, expires_at) VALUES ($1, 'reset', decode(repeat('aa', 32), 'hex'), NOW() - interval '40 days'), ($1, 'reset', decode(repeat('bb', 32), 'hex'), NOW() + interval '1 hour')`, [admin.id]);
    const r = await runPurge();
    expect(r.housekeeping).toBe(2);
    expect((await sql(`SELECT dedupe_key FROM survey.notifications ORDER BY dedupe_key`)).rows.map((x) => x.dedupe_key)).toEqual(['new-1', 'unread-1']);
    expect(await count('account_tokens')).toBe(1);
  });
});

describe('vue d\'ensemble et notification de conservation', () => {
  it('états : conservée, échéance sous 30 jours, purge attendue ; réservée à l\'administrateur', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const inv = await mk('investigator');
    expect((await submit(inv)).status).toBe(201);
    expect((await api().get(`${API}/compliance/retention`)).status).toBe(401);
    expect((await api().get(`${API}/compliance/retention`).set(sAuth(sup))).status).toBe(403);
    expect((await api().get(`${API}/compliance/retention`).set(sAuth(inv))).status).toBe(403);

    expect((await api().get(`${API}/compliance/retention`).set(sAuth(admin))).body.data.campaigns).toEqual([]);
    await sql(`UPDATE survey.campaigns SET status = 'closed' WHERE id = $1`, [campaignId]);
    const get = async () => (await api().get(`${API}/compliance/retention`).set(sAuth(admin))).body.data;
    expect((await get()).campaigns[0]).toMatchObject({ campaign_id: campaignId, retention_months: 24, responses: 1, state: 'retained' });
    expect((await get()).retention_months).toBe(24);
    // Échéance dans 10 jours : 24 mois moins 10 jours → clôturée il y a 24 mois - 10 j.
    await backdateClosure(campaignId, '23 months 20 days');
    const soon = (await get()).campaigns[0];
    expect(soon.state).toBe('due_soon');
    expect(soon.days_left).toBeGreaterThan(0);
    expect(soon.days_left).toBeLessThanOrEqual(30);
    // Notification à l'administrateur, une seule fois.
    const n1 = await api().get(`${API}/notifications`).set(sAuth(admin));
    expect(n1.body.data.items.filter((n: any) => n.kind === 'retention_due')).toHaveLength(1);
    const n2 = await api().get(`${API}/notifications`).set(sAuth(admin));
    expect(n2.body.data.items.filter((n: any) => n.kind === 'retention_due')).toHaveLength(1);
    await backdateClosure(campaignId, '25 months');
    expect((await get()).campaigns[0].state).toBe('purge_pending');
    await runPurge();
    const after = await get();
    expect(after.campaigns[0]).toMatchObject({ responses: 0, state: 'empty' });
    expect(after.recent_runs[0]).toMatchObject({ responses_removed: 1 });
    expect((await overview()).campaigns).toHaveLength(1);
  });
});

describe('registre des demandes d\'effacement', () => {
  const create = (u: { token: string }, body: object) => api().post(`${API}/erasure-requests`).set(sAuth(u)).send(body);
  const patch = (u: { token: string }, id: string, body: object) => api().patch(`${API}/erasure-requests/${id}`).set(sAuth(u)).send(body);

  it('droits : administrateur seulement ; paramètres invalides refusés', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    expect((await api().get(`${API}/erasure-requests`)).status).toBe(401);
    expect((await api().get(`${API}/erasure-requests`).set(sAuth(sup))).status).toBe(403);
    expect((await create(sup, { channel: 'email' })).status).toBe(403);
    expect((await create(admin, { channel: 'pigeon' })).status).toBe(400);
    expect((await create(admin, { channel: 'email', note: 'x'.repeat(401) })).status).toBe(400);
    expect((await create(admin, { channel: 'email', received_on: 'hier' })).status).toBe(400);
    expect((await patch(admin, 'pas-un-uuid', { status: 'searching' })).status).toBe(400);
  });

  it('cycle : reçue → en recherche → effacée (avec l\'identifiant d\'opération) ; l\'issue est définitive ; délai de 30 jours ; journalisé', async () => {
    const admin = await mk('survey_admin');
    const r = await create(admin, { channel: 'phone', received_on: new Date(Date.now() - 40 * 86400e3).toISOString().slice(0, 10), note: 'Demande reçue au bureau de Dakar' });
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ channel: 'phone', status: 'received', overdue: true });
    expect(r.body.data.tracking).toMatch(/^[0-9A-F]{8}$/);
    const id = r.body.data.id;
    const fresh = await create(admin, { channel: 'email' });
    expect(fresh.body.data).toMatchObject({ overdue: false });
    expect((new Date(fresh.body.data.due_on).getTime() - new Date(fresh.body.data.received_on).getTime()) / 86400e3).toBe(30);

    expect((await patch(admin, id, { status: 'searching' })).body.data.status).toBe('searching');
    // « effacée » exige l'opération d'effacement.
    expect((await patch(admin, id, { status: 'erased' })).status).toBe(422);
    const op = '5b8f6c3e-1d42-4e0a-9a57-0c1f2b3d4e5f';
    const done = await patch(admin, id, { status: 'erased', operation_id: op });
    expect(done.status).toBe(200);
    expect(done.body.data).toMatchObject({ status: 'erased', operation_id: op, overdue: false });
    expect(done.body.data.closed_at).not.toBeNull();
    // Définitive.
    expect((await patch(admin, id, { status: 'refused' })).status).toBe(409);
    expect((await patch(admin, id, { note: 'autre' })).status).toBe(409);
    expect((await api().patch(`${API}/erasure-requests/5b8f6c3e-1d42-4e0a-9a57-0c1f2b3d0000`).set(sAuth(admin)).send({ status: 'searching' })).status).toBe(404);

    // Liste : les demandes ouvertes d'abord ; filtre « open ».
    const all = (await api().get(`${API}/erasure-requests`).set(sAuth(admin))).body.data;
    expect(all).toHaveLength(2);
    expect(all[0].status).toBe('received');
    const open = (await api().get(`${API}/erasure-requests?status=open`).set(sAuth(admin))).body.data;
    expect(open).toHaveLength(1);
    expect((await sql(`SELECT action FROM survey.audit_log WHERE action LIKE 'erasure_request.%' ORDER BY id`)).rows.map((x) => x.action))
      .toEqual(['erasure_request.created', 'erasure_request.created', 'erasure_request.updated', 'erasure_request.updated']);
    // Le registre ne garde aucune identité : colonnes limitées.
    expect(Object.keys(done.body.data).sort()).toEqual(['channel', 'closed_at', 'created_at', 'due_on', 'id', 'note', 'operation_id', 'overdue', 'received_on', 'status', 'tracking', 'updated_at']);
  });

  it('règles en base (même par SQL direct) : état initial, issue définitive, « effacée » sans opération, pas de suppression', async () => {
    const admin = await mk('survey_admin');
    const id = (await create(admin, { channel: 'mail' })).body.data.id;
    const pool = new Pool({ connectionString: appUrl(), max: 1 });
    try {
      await expect(pool.query(`INSERT INTO survey.erasure_requests (channel, status) VALUES ('email', 'erased')`)).rejects.toBeTruthy();
      await expect(pool.query(`UPDATE survey.erasure_requests SET status = 'erased' WHERE id = $1`, [id])).rejects.toBeTruthy();
      await pool.query(`UPDATE survey.erasure_requests SET status = 'not_found' WHERE id = $1`, [id]);
      await expect(pool.query(`UPDATE survey.erasure_requests SET status = 'searching' WHERE id = $1`, [id])).rejects.toBeTruthy();
      await expect(pool.query(`DELETE FROM survey.erasure_requests WHERE id = $1`, [id])).rejects.toBeTruthy();
    } finally { await pool.end(); }
  });
});
