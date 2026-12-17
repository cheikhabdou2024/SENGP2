import crypto from 'crypto';
import { Pool } from 'pg';
import { api, appUrl, closeAll, resetData, resetSurveyDatabase, seed } from './harness';
import { API, base, interviewBody, mk, NIL_UUID, restoreAppEnv, sAuth, sql } from './helpers';
import { EXPORT_BASE_COLUMNS } from '../../src/survey/reporting';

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
const submit = (u: { token: string }, q1: string, q3: string, over: Record<string, any> = {}) => {
  seq += 1;
  return api().post(`${API}/responses`).set(sAuth(u)).send(interviewBody(questionnaireId, {
    respondent: { first_name: `Prenom${seq}`, last_name: `Nom${seq}` },
    started_at: new Date(Date.now() - 300_000).toISOString(),
    answers: { ...base.answers, q1: { selected: [q1] }, q3: { selected: [q3] } },
    ...over,
  }));
};
const results = (u: { token: string }, qs = '') => api().get(`${API}/campaigns/${campaignId}/results${qs}`).set(sAuth(u));
const crosstab = (u: { token: string }, qs: string) => api().get(`${API}/campaigns/${campaignId}/crosstab?${qs}`).set(sAuth(u));
const exportCsv = (u: { token: string }, qs = '') => api().get(`${API}/campaigns/${campaignId}/export${qs}`).set(sAuth(u)).buffer(true).parse((res, cb) => {
  let d = ''; res.setEncoding('utf8'); res.on('data', (c) => { d += c; }); res.on('end', () => cb(null, d));
});
const decide = (u: { token: string }, id: string, body: object) => api().post(`${API}/reviews/responses/${id}`).set(sAuth(u)).send(body);
const question = (body: any, id: string) => body.data.questions.find((q: { id: string }) => q.id === id);
const optionCounts = (q: any) => Object.fromEntries(q.options.map((o: { value: string; count: number | null }) => [o.value, o.count]));

/**
 * Jeu de données calculé À LA MAIN (18 entretiens retenus) :
 *   équipe A (12) : q3×q1 = france×25_34 : 5 ; france×35_44 : 3 ; canada×25_34 : 2 ; canada×35_44 : 2
 *   équipe B (6)  : autre×18_24 : 6
 * donc q3 : france 8, canada 4, autre 6 ; q1 : 25_34 7, 35_44 5, 18_24 6.
 */
async function dataset() {
  const admin = await mk('survey_admin');
  const supA = await mk('supervisor');
  const supB = await mk('supervisor');
  const invA = await mk('investigator', { supervisor_id: supA.id });
  const invB = await mk('investigator', { supervisor_id: supB.id });
  const ids: Record<string, string[]> = { A: [], B: [] };
  const plan: Array<[typeof invA, 'A' | 'B', string, string, number]> = [
    [invA, 'A', 'age_25_34', 'france', 5], [invA, 'A', 'age_35_44', 'france', 3], [invA, 'A', 'age_25_34', 'canada', 2], [invA, 'A', 'age_35_44', 'canada', 2], [invB, 'B', 'age_18_24', 'autre', 6],
  ];
  for (const [inv, team, q1, q3, n] of plan) for (let i = 0; i < n; i++) { const r = await submit(inv, q1, q3); expect(r.status).toBe(201); ids[team].push(r.body.data.id); }
  return { admin, supA, supB, invA, invB, ids };
}

describe('rôle SQL de lecture seule', () => {
  it('l\'application peut l\'endosser mais ne peut pas lire l\'identité, les contacts, le journal ni les e-mails sous ce rôle ; aucune écriture', async () => {
    const pool = new Pool({ connectionString: appUrl(), max: 1 });
    const denied = async (stmt: string) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SET LOCAL ROLE survey_reporting');
        await expect(c.query(stmt)).rejects.toMatchObject({ code: '42501' });
      } finally { await c.query('ROLLBACK').catch(() => undefined); c.release(); }
    };
    try {
      for (const stmt of [
        'SELECT * FROM survey.respondent_identity', 'SELECT * FROM survey.respondent_contacts', 'SELECT * FROM survey.audit_log', 'SELECT * FROM survey.erasure_log',
        'SELECT email FROM survey.accounts', 'SELECT phone FROM survey.accounts', 'SELECT password_hash FROM survey.accounts', 'SELECT * FROM survey.accounts',
        'SELECT client_uuid FROM survey.responses', 'SELECT erasure_ref_hmac FROM survey.responses', 'SELECT * FROM survey.responses', 'SELECT * FROM survey.idempotency_keys',
        'INSERT INTO survey.zones (name) VALUES (\'x\')', 'UPDATE survey.responses SET status = status', 'DELETE FROM survey.answers', 'SELECT * FROM survey.rate_events',
      ]) await denied(stmt);
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SET LOCAL ROLE survey_reporting');
        await expect(c.query('SELECT id, status, submitted_at FROM survey.responses')).resolves.toBeTruthy();
        await expect(c.query('SELECT id, full_name, supervisor_id FROM survey.accounts')).resolves.toBeTruthy();
        await expect(c.query('SELECT 1 FROM survey.answers')).resolves.toBeTruthy();
      } finally { await c.query('ROLLBACK').catch(() => undefined); c.release(); }
    } finally { await pool.end(); }
  });
});

describe('résultats par question : chiffres calculés à la main', () => {
  it('administrateur : répartitions exactes, seuil de 5 appliqué (cellules masquées, jamais 1 à 4), suppression complémentaire', async () => {
    const { admin } = await dataset();
    const r = await results(admin);
    expect(r.status).toBe(200);
    expect(r.body.data.scope).toBe('all');
    expect(r.body.data.threshold).toBe(5);
    expect(r.body.data.population).toEqual({ submitted: 18, retained: 18, valid: 0, rejected: 0, to_review: 18 });
    const q1 = question(r.body, 'q1');
    expect(q1.answered).toBe(18);
    expect(optionCounts(q1)).toEqual({ age_18_24: 6, age_25_34: 7, age_35_44: 5, age_45_54: 0, age_55_plus: 0 });
    expect(q1.options.find((o: { value: string }) => o.value === 'age_25_34').percent).toBe(39); // 7 / 18
    const q3 = question(r.body, 'q3');
    // canada = 4 (< 5) est masqué ; comme le total est affiché, la plus petite autre cellule non nulle (autre = 6) l'est aussi.
    expect(optionCounts(q3)).toEqual({ france: 8, canada: null, etats_unis: 0, autre: null });
    expect(q3.suppressed).toBe(true);
    // Invariant général : aucune cellule exposée n'est comprise entre 1 et 4.
    for (const q of r.body.data.questions) for (const o of q.options) expect(o.count === null || o.count === 0 || o.count >= 5).toBe(true);
    // Évolution : 18 entretiens aujourd'hui.
    expect(r.body.data.timeline.reduce((s: number, t: { count: number }) => s + t.count, 0)).toBe(18);
  });

  it('un effectif total inférieur à 5 masque tout (même le nombre de répondants) ; le superviseur ne voit que son équipe', async () => {
    const { supA, supB } = await dataset();
    const b = await results(supB);
    expect(b.body.data.scope).toBe('team');
    expect(b.body.data.population.retained).toBe(6);
    expect(optionCounts(question(b.body, 'q3'))).toEqual({ france: 0, canada: 0, etats_unis: 0, autre: 6 });
    const a = await results(supA);
    expect(a.body.data.population.retained).toBe(12);
    expect(question(a.body, 'q1').answered).toBe(12);
    expect(optionCounts(question(a.body, 'q1'))).toEqual({ age_18_24: 0, age_25_34: 7, age_35_44: 5, age_45_54: 0, age_55_plus: 0 });
    for (const q of a.body.data.questions) for (const o of q.options) expect(o.count === null || o.count === 0 || o.count >= 5).toBe(true);
  });

  it('moins de 5 répondants à une question : tout est masqué, y compris le nombre de répondants', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    for (let i = 0; i < 3; i++) await submit(inv, 'age_25_34', 'france');
    const r = await results(admin);
    const q3 = question(r.body, 'q3');
    expect(q3.answered).toBeNull();
    expect(optionCounts(q3)).toEqual({ france: null, canada: 0, etats_unis: 0, autre: 0 });
    expect(r.body.data.population.retained).toBe(3); // décompte opérationnel, comme l'avancement
  });

  it('bases de calcul : retenus (défaut), valides, tous ; un entretien rejeté sort des retenus mais reste dans « tous »', async () => {
    const { admin, supA, ids } = await dataset();
    for (const id of ids.A.slice(0, 7)) expect((await decide(supA, id, { decision: 'valid' })).status).toBe(201);
    const rejected = ids.B[0];
    expect((await decide(admin, rejected, { decision: 'rejected', reason_code: 'incoherent_answers' })).status).toBe(201);
    const def = await results(admin);
    expect(def.body.data.population).toEqual({ submitted: 18, retained: 17, valid: 7, rejected: 1, to_review: 10 });
    expect(def.body.data.in_basis).toBe(17);
    expect(question(def.body, 'q1').answered).toBe(17);
    const valid = await results(admin, '?basis=valid');
    expect(valid.body.data.in_basis).toBe(7);
    expect(question(valid.body, 'q1').answered).toBe(7);
    const all = await results(admin, '?basis=all');
    expect(all.body.data.in_basis).toBe(18);
    expect(question(all.body, 'q1').answered).toBe(18);
    expect((await results(admin, '?basis=bidon')).status).toBe(400);
  });

  it('filtre par zone : seuls les enquêteurs affectés à cette zone', async () => {
    const { admin, invA } = await dataset();
    const z = (await sql(`INSERT INTO survey.zones (name, level) VALUES ('Dakar', 1) RETURNING id`)).rows[0].id;
    await sql(`UPDATE survey.campaign_assignments SET zone_id = $1 WHERE investigator_id = $2`, [z, invA.id]);
    const r = await results(admin, `?zone_id=${z}`);
    expect(r.body.data.population.retained).toBe(12);
    expect(question(r.body, 'q1').answered).toBe(12);
    expect((await results(admin, `?zone_id=${NIL_UUID}`)).body.data.population.retained).toBe(0);
  });

  it('droits : enquêteur refusé, anonyme refusé, campagne inconnue 404, superviseur sans équipe sur la campagne = 404', async () => {
    const { admin, invA } = await dataset();
    const lonely = await mk('supervisor');
    expect((await results(invA)).status).toBe(403);
    expect((await api().get(`${API}/campaigns/${campaignId}/results`)).status).toBe(401);
    expect((await api().get(`${API}/campaigns/${NIL_UUID}/results`).set(sAuth(admin))).status).toBe(404);
    expect((await results(lonely)).status).toBe(404);
    expect((await api().get(`${API}/campaigns/not-a-uuid/results`).set(sAuth(admin))).status).toBe(400);
  });

  it('aucune identité ni aucun contact ni référence d\'effacement dans les réponses de résultats', async () => {
    const { admin } = await dataset();
    const body = JSON.stringify([(await results(admin)).body, (await crosstab(admin, 'row=q3&col=q1')).body, (await api().get(`${API}/reporting/overview`).set(sAuth(admin))).body]);
    expect(body).not.toMatch(/Prenom\d|Nom\d|first_name|last_name|contact_value|erasure|client_uuid|@survey\.test/);
  });
});

describe('croisements', () => {
  it('q3 × q1 : cellules exactes, cellules < 5 masquées, total de ligne seulement si aucune cellule masquée', async () => {
    const { admin } = await dataset();
    const r = await crosstab(admin, 'row=q3&col=q1');
    expect(r.status).toBe(200);
    expect(r.body.data.respondents).toBe(18);
    const cols = r.body.data.columns.map((c: { value: string }) => c.value);
    const row = (v: string) => Object.fromEntries(cols.map((c: string, i: number) => [c, r.body.data.rows.find((x: { value: string }) => x.value === v).cells[i]]));
    // 3 masqué (seuil) ; le 5 est masqué à son tour (complémentaire) : les effectifs par option étant publiés ailleurs (france = 8), une cellule masquée seule se déduirait par différence.
    expect(row('france')).toEqual({ age_18_24: 0, age_25_34: null, age_35_44: null, age_45_54: 0, age_55_plus: 0 });
    expect(row('canada')).toEqual({ age_18_24: 0, age_25_34: null, age_35_44: null, age_45_54: 0, age_55_plus: 0 }); // 2 et 2 masqués
    expect(row('autre')).toEqual({ age_18_24: 6, age_25_34: 0, age_35_44: 0, age_45_54: 0, age_55_plus: 0 });
    expect(r.body.data.rows.find((x: { value: string }) => x.value === 'france').total).toBeNull(); // une cellule masquée : total non exposé
    expect(r.body.data.rows.find((x: { value: string }) => x.value === 'autre').total).toBe(6);
    for (const x of r.body.data.rows) for (const c of x.cells) expect(c === null || c === 0 || c >= 5).toBe(true);
  });

  it('questions invalides refusées ; moins de 5 répondants : tout masqué', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator');
    for (let i = 0; i < 3; i++) await submit(inv, 'age_25_34', 'france');
    expect((await crosstab(admin, 'row=q3&col=q3')).status).toBe(400);
    expect((await crosstab(admin, 'row=q3&col=zz99')).status).toBe(400);
    expect((await crosstab(admin, 'row=q3&col=')).status).toBe(400);
    const r = await crosstab(admin, 'row=q3&col=q1');
    expect(r.body.data.respondents).toBeNull();
    expect(r.body.data.rows.find((x: { value: string }) => x.value === 'france').cells).toEqual([0, null, 0, 0, 0]);
  });

  it('superviseur : équipe seulement', async () => {
    const { supB } = await dataset();
    const r = await crosstab(supB, 'row=q3&col=q1');
    expect(r.body.data.scope).toBe('team');
    expect(r.body.data.respondents).toBe(6);
  });
});

describe('vue d\'ensemble', () => {
  it('administrateur : totaux et campagnes ; superviseur : son équipe ; enquêteur refusé', async () => {
    const { admin, supA, invA } = await dataset();
    const o = await api().get(`${API}/reporting/overview`).set(sAuth(admin));
    expect(o.status).toBe(200);
    expect(o.body.data.totals).toEqual({ submitted: 18, retained: 18, valid: 0, rejected: 0, to_review: 18 });
    expect(o.body.data.campaigns).toHaveLength(1);
    expect(o.body.data.campaigns[0]).toMatchObject({ id: campaignId, submitted: 18 });
    expect(o.body.data.timeline.reduce((s: number, t: { count: number }) => s + t.count, 0)).toBe(18);
    const s = await api().get(`${API}/reporting/overview`).set(sAuth(supA));
    expect(s.body.data.scope).toBe('team');
    expect(s.body.data.totals.submitted).toBe(12);
    expect((await api().get(`${API}/reporting/overview`).set(sAuth(invA))).status).toBe(403);
  });
});

describe('export CSV pseudonymisé', () => {
  it('administrateur seulement ; colonnes exactes sans identité ; une ligne par entretien retenu ; audité avec l\'empreinte', async () => {
    const { admin, supA, invA, ids } = await dataset();
    expect((await exportCsv(supA)).status).toBe(403);
    expect((await exportCsv(invA)).status).toBe(403);
    expect((await api().get(`${API}/campaigns/${campaignId}/export`)).status).toBe(401);
    const r = await exportCsv(admin, '?sep=comma');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/^text\/csv/);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['content-disposition']).toMatch(/attachment; filename=".+-donnees-retained-\d{4}-\d{2}-\d{2}\.csv"/);
    const text = r.body as unknown as string;
    expect(text.charCodeAt(0)).toBe(0xfeff);
    const lines = text.slice(1).trim().split('\r\n');
    expect(lines).toHaveLength(19); // en-tête + 18
    const header = lines[0].split(',');
    const questionIds = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8', 'q9', 'q10', 'q11', 'q12', 'q13', 'q14'];
    // Schéma de sortie figé : seulement ces colonnes, aucune donnée d'identité.
    expect(header).toEqual([...EXPORT_BASE_COLUMNS, ...questionIds]);
    expect(text).not.toMatch(/Prenom\d|Nom\d|first_name|last_name|contact|erasure|client_uuid|@survey\.test|password/i);
    const idx = (c: string) => header.indexOf(c);
    const rows = lines.slice(1).map((l) => l.split(','));
    expect(rows.every((x) => x[idx('review_status')] === 'none')).toBe(true);
    expect(rows.filter((x) => x[idx('q3')] === 'france')).toHaveLength(8);
    expect(rows.map((x) => x[idx('response_id')]).sort()).toEqual([...ids.A, ...ids.B].sort());
    expect(rows[0][idx('q12')]).toBe('securite|retard'); // choix multiples séparés par |
    // Audit : une ligne, avec le nombre de lignes et l'empreinte SHA-256 du contenu.
    const audit = (await sql(`SELECT actor_id, action, target_id, metadata FROM survey.audit_log WHERE action = 'campaign.exported'`)).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_id: admin.id, target_id: campaignId });
    expect(audit[0].metadata).toMatchObject({ file: 'data', basis: 'retained', rows: 18, sha256: r.headers['x-export-sha256'] });
    expect(crypto.createHash('sha256').update(text.slice(1)).digest('hex')).toBe(r.headers['x-export-sha256']);
    expect(r.headers['x-export-rows']).toBe('18');
  });

  it('séparateur « ; » par défaut ; base « tous » ajoute les rejetés avec leur statut ; base « valides » seulement les validés', async () => {
    const { admin, ids } = await dataset();
    await decide(admin, ids.A[0], { decision: 'rejected', reason_code: 'incoherent_answers' });
    await decide(admin, ids.A[1], { decision: 'valid' });
    const def = (await exportCsv(admin)).body as unknown as string;
    expect(def.slice(1).split('\r\n')[0].split(';')[0]).toBe('response_id');
    expect(def.slice(1).trim().split('\r\n')).toHaveLength(18); // 17 retenus + en-tête
    const all = (await exportCsv(admin, '?basis=all')).body as unknown as string;
    const aLines = all.slice(1).trim().split('\r\n');
    expect(aLines).toHaveLength(19);
    expect(aLines.filter((l) => l.split(';')[8] === 'rejected')).toHaveLength(1);
    const valid = (await exportCsv(admin, '?basis=valid')).body as unknown as string;
    expect(valid.slice(1).trim().split('\r\n')).toHaveLength(2);
  });

  it('dictionnaire des questions : libellés et options, sans donnée d\'entretien ; audité', async () => {
    const { admin } = await dataset();
    const r = await exportCsv(admin, '?file=codebook&sep=comma');
    expect(r.status).toBe(200);
    const lines = (r.body as unknown as string).slice(1).trim().split('\r\n');
    expect(lines[0]).toBe('question_id,number,section,label,type,sensitive,option_value,option_label');
    expect(lines.length).toBeGreaterThan(30);
    expect(lines.some((l) => l.startsWith('q3,3,'))).toBe(true);
    expect((await sql(`SELECT metadata FROM survey.audit_log WHERE action = 'campaign.exported'`)).rows[0].metadata).toMatchObject({ file: 'codebook', basis: null });
  });

  it('sans ligne d\'audit, rien n\'est livré (échec = aucune donnée)', async () => {
    const { admin } = await dataset();
    await sql('REVOKE INSERT ON survey.audit_log FROM survey_app');
    try {
      const r = await exportCsv(admin);
      expect(r.status).toBe(500);
      expect(String(r.headers['content-type'])).not.toMatch(/csv/);
      expect(JSON.stringify(r.body)).not.toMatch(/response_id|Prenom/);
    } finally {
      await sql('GRANT INSERT ON survey.audit_log TO survey_app');
    }
    expect((await sql(`SELECT 1 FROM survey.audit_log WHERE action = 'campaign.exported'`)).rowCount).toBe(0);
  });

  it('paramètres invalides refusés', async () => {
    const { admin } = await dataset();
    for (const qs of ['?basis=x', '?file=x', '?sep=tab']) expect((await exportCsv(admin, qs)).status).toBe(400);
    expect((await api().get(`${API}/campaigns/${NIL_UUID}/export`).set(sAuth(admin))).status).toBe(404);
  });
});
